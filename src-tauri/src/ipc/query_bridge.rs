//! Forwards driver `QueryEvent`s from the bounded internal mpsc channel to a
//! Tauri `Channel<QueryEvent>`.

use std::sync::Arc;

use tauri::ipc::Channel;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::error::AppError;
use crate::models::query::{QueryEvent, QueryId, QueryRequest};
use crate::state::{ConnectionManager, RunningQuery};

fn is_terminal(event: &QueryEvent) -> bool {
    matches!(
        event,
        QueryEvent::Finished { .. } | QueryEvent::Failed { .. }
    )
}

/// Starts a query and forwards every event, including the single terminal
/// event, to `on_event`. If `Channel::send` fails (for example the webview
/// reloaded), the receiver is dropped and cancellation is triggered so the
/// driver stops and cleans up.
pub async fn forward_query(
    manager: Arc<ConnectionManager>,
    request: QueryRequest,
    on_event: Channel<QueryEvent>,
) -> Result<(), AppError> {
    let RunningQuery {
        query_id,
        receiver,
        driver,
    } = manager.start_query_async(request).await?;
    forward_running_query(manager, query_id, receiver, driver, on_event).await
}

async fn forward_running_query(
    manager: Arc<ConnectionManager>,
    query_id: QueryId,
    mut receiver: mpsc::Receiver<QueryEvent>,
    driver: JoinHandle<()>,
    on_event: Channel<QueryEvent>,
) -> Result<(), AppError> {
    let mut terminal_sent = false;

    while let Some(event) = receiver.recv().await {
        let terminal = is_terminal(&event);
        if let Err(send_error) = on_event.send(event) {
            let _ = manager.cancel_query(&query_id).await;
            drop(receiver);
            return match driver.await {
                Ok(()) => Err(AppError::internal(format!(
                    "Failed to deliver query event: {send_error}"
                ))),
                Err(join_error) => Err(AppError::internal(format!(
                    "Query task failed after channel closed ({send_error}): {join_error}"
                ))),
            };
        }
        if terminal {
            terminal_sent = true;
            break;
        }
    }

    drop(receiver);
    let driver_result = driver.await;

    if terminal_sent {
        // A terminal event was forwarded. Still surface a driver task panic
        // instead of silently returning Ok.
        return match driver_result {
            Ok(()) => Ok(()),
            Err(join_error) => Err(AppError::internal(format!(
                "Query task failed after terminal event: {join_error}"
            ))),
        };
    }

    match driver_result {
        Ok(()) => {
            // The driver ended without sending a terminal event. Emit a
            // synthetic Failed event so the frontend never waits forever.
            let error = AppError::internal("Query task ended without sending a terminal event.");
            match on_event.send(QueryEvent::Failed {
                query_id,
                error: error.clone(),
            }) {
                Ok(()) => Ok(()),
                Err(send_error) => Err(AppError::internal(format!(
                    "Failed to deliver terminal query event: {send_error}"
                ))),
            }
        }
        Err(join_error) => {
            let error = AppError::internal(format!("Query task failed: {join_error}"));
            let _ = on_event.send(QueryEvent::Failed {
                query_id,
                error: error.clone(),
            });
            Err(error)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    use tauri::ipc::InvokeResponseBody;
    use uuid::Uuid;

    use crate::credentials::MemoryCredentialStore;
    use crate::models::query::QueryStats;
    use crate::models::ConnectionConfig;

    async fn sqlite_manager() -> (tempfile::TempDir, Arc<ConnectionManager>, String) {
        let temp = tempfile::tempdir().expect("tempdir");
        let config_path = ConnectionManager::config_path_in(temp.path());
        let manager = Arc::new(
            ConnectionManager::load(config_path, Arc::new(MemoryCredentialStore::default()))
                .expect("load manager"),
        );
        let db_path = temp.path().join("bridge.sqlite");
        let saved = manager
            .save_connection(
                ConnectionConfig::Sqlite {
                    id: String::new(),
                    name: "Bridge test".to_owned(),
                    path: db_path.to_string_lossy().into_owned(),
                    read_only: false,
                    create_if_missing: true,
                    environment: crate::models::ConnectionEnvironment::None,
                },
                None,
                None,
            )
            .expect("save connection");
        let id = saved.id().to_owned();
        manager.connect(&id).await.expect("connect sqlite");
        (temp, manager, id)
    }

    fn capture_channel() -> (Channel<QueryEvent>, Arc<Mutex<Vec<QueryEvent>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&events);
        let channel = Channel::new(move |body| {
            let json = match body {
                InvokeResponseBody::Json(json) => json,
                InvokeResponseBody::Raw(_) => return Ok(()),
            };
            let event: QueryEvent = serde_json::from_str(&json)?;
            captured.lock().expect("events lock").push(event);
            Ok(())
        });
        (channel, events)
    }

    fn request(connection_id: &str, sql: &str) -> QueryRequest {
        QueryRequest {
            query_id: Uuid::new_v4().to_string(),
            connection_id: connection_id.to_owned(),
            database_name: None,
            sql: sql.to_owned(),
            row_cap: None,
            params: None,
            record_history: None,
        }
    }

    #[tokio::test]
    async fn forwards_fast_single_row_query_with_exactly_one_terminal_event() {
        let (_temp, manager, connection_id) = sqlite_manager().await;
        let (channel, events) = capture_channel();
        forward_query(
            manager,
            request(
                &connection_id,
                "SELECT '{\"Plan\":{\"Node Type\":\"Seq Scan\"}}' AS plan",
            ),
            channel,
        )
        .await
        .expect("forward_query");

        let events = events.lock().expect("events lock");
        let terminal_count = events.iter().filter(|event| is_terminal(event)).count();
        assert_eq!(terminal_count, 1, "exactly one terminal event");
        assert!(matches!(events.first(), Some(QueryEvent::Started { .. })));
        assert!(matches!(
            events.last(),
            Some(QueryEvent::Finished { stats, .. }) if !stats.truncated && !stats.canceled
        ));
        let batch_rows: usize = events
            .iter()
            .filter_map(|event| match event {
                QueryEvent::Batch { batch } => Some(batch.rows.len()),
                _ => None,
            })
            .sum();
        assert_eq!(batch_rows, 1);
    }

    #[tokio::test]
    async fn missing_terminal_event_is_reported_as_failed() {
        let (_temp, manager, _connection_id) = sqlite_manager().await;
        let (channel, events) = capture_channel();
        let (sender, receiver) = mpsc::channel::<QueryEvent>(8);
        drop(sender);
        let driver = tokio::spawn(async {});
        let result = forward_running_query(
            Arc::clone(&manager),
            Uuid::new_v4().to_string(),
            receiver,
            driver,
            channel,
        )
        .await;

        assert!(result.is_ok());
        let events = events.lock().expect("events lock");
        assert_eq!(events.len(), 1);
        assert!(matches!(
            events.first(),
            Some(QueryEvent::Failed { error, .. }) if error.code == crate::error::ErrorCode::Internal
        ));
    }

    #[tokio::test]
    async fn channel_send_failure_does_not_return_ok() {
        let (_temp, manager, connection_id) = sqlite_manager().await;
        let channel = Channel::<QueryEvent>::new(|_| Err(tauri::Error::FailedToReceiveMessage));
        let error = forward_query(manager, request(&connection_id, "SELECT 1"), channel)
            .await
            .expect_err("channel send failure must be reported");
        assert_eq!(error.code, crate::error::ErrorCode::Internal);
        assert!(error.message.contains("Failed to deliver query event"));
    }

    #[tokio::test]
    async fn driver_failure_is_not_reported_as_ok() {
        let (_temp, manager, _connection_id) = sqlite_manager().await;
        let (channel, events) = capture_channel();
        let (sender, receiver) = mpsc::channel::<QueryEvent>(8);
        drop(sender);
        let driver = tokio::spawn(async {
            std::future::pending::<()>().await;
        });
        driver.abort();
        let result = forward_running_query(
            Arc::clone(&manager),
            Uuid::new_v4().to_string(),
            receiver,
            driver,
            channel,
        )
        .await;

        assert!(result.is_err(), "driver task failure must not return Ok");
        let events = events.lock().expect("events lock");
        assert_eq!(events.len(), 1);
        assert!(matches!(
            events.first(),
            Some(QueryEvent::Failed { error, .. }) if error.code == crate::error::ErrorCode::Internal
        ));
    }

    // Keep QueryStats imported for readers comparing this test module with
    // state.rs query tests; also verifies the type has the expected shape.
    #[test]
    fn terminal_event_classification() {
        let finished = QueryEvent::Finished {
            query_id: "q".to_owned(),
            stats: QueryStats {
                query_id: "q".to_owned(),
                rows_returned: 1,
                rows_affected: None,
                duration_ms: 0,
                canceled: false,
                truncated: false,
                row_cap: 10_000,
            },
        };
        assert!(is_terminal(&finished));
        assert!(!is_terminal(&QueryEvent::Started {
            query_id: "q".to_owned(),
            columns: vec![],
        }));
    }
}

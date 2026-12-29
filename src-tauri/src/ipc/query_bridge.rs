//! Forwards driver `QueryEvent`s from the bounded internal mpsc channel to a
//! Tauri `Channel<QueryEvent>`.

use std::sync::Arc;

use tauri::ipc::Channel;

use crate::error::AppError;
use crate::models::query::{QueryEvent, QueryRequest};
use crate::state::{ConnectionManager, RunningQuery};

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
        mut receiver,
        driver,
    } = manager.start_query(request)?;

    while let Some(event) = receiver.recv().await {
        let terminal = matches!(
            event,
            QueryEvent::Finished { .. } | QueryEvent::Failed { .. }
        );
        if on_event.send(event).is_err() {
            let _ = manager.cancel_query(&query_id).await;
            drop(receiver);
            let _ = driver.await;
            return Ok(());
        }
        if terminal {
            break;
        }
    }

    drop(receiver);
    let _ = driver.await;
    Ok(())
}

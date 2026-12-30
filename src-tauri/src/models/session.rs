//! PostgreSQL live session / lock inspection models.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// One live PostgreSQL backend from `pg_stat_activity`, augmented with
/// blocking PIDs from `pg_blocking_pids(pid)` where available.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct PgSessionInfo {
    pub pid: i32,
    pub database_name: Option<String>,
    pub username: Option<String>,
    pub application_name: Option<String>,
    pub client_addr: Option<String>,
    /// Backend state (`active`, `idle`, `idle in transaction`, etc.).
    pub state: Option<String>,
    pub wait_event_type: Option<String>,
    pub wait_event: Option<String>,
    /// Backends currently blocking this session (empty when unavailable).
    pub blocking_pids: Vec<i32>,
    /// Elapsed time for the current query/transaction in milliseconds, encoded
    /// as an exact decimal string rather than a JSON number.
    pub duration_ms: Option<String>,
    pub query: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pg_session_info_serializes_with_camel_case_fields() {
        let info = PgSessionInfo {
            pid: 4242,
            database_name: Some("app".to_owned()),
            username: Some("alice".to_owned()),
            application_name: Some("dbloon".to_owned()),
            client_addr: Some("10.0.0.5".to_owned()),
            state: Some("active".to_owned()),
            wait_event_type: Some("Lock".to_owned()),
            wait_event: Some("relation".to_owned()),
            blocking_pids: vec![17, 23],
            duration_ms: Some("1523".to_owned()),
            query: Some("SELECT * FROM orders FOR UPDATE".to_owned()),
        };

        let value = serde_json::to_value(&info).expect("serialize PgSessionInfo");
        assert_eq!(value["pid"], 4242);
        assert_eq!(value["databaseName"], "app");
        assert_eq!(value["username"], "alice");
        assert_eq!(value["applicationName"], "dbloon");
        assert_eq!(value["clientAddr"], "10.0.0.5");
        assert_eq!(value["state"], "active");
        assert_eq!(value["waitEventType"], "Lock");
        assert_eq!(value["waitEvent"], "relation");
        assert_eq!(value["blockingPids"], serde_json::json!([17, 23]));
        assert_eq!(value["durationMs"], "1523");
        assert_eq!(value["query"], "SELECT * FROM orders FOR UPDATE");
        assert!(value.get("database_name").is_none());
        assert!(value.get("blocking_pids").is_none());

        let empty = PgSessionInfo {
            pid: 7,
            database_name: None,
            username: None,
            application_name: None,
            client_addr: None,
            state: None,
            wait_event_type: None,
            wait_event: None,
            blocking_pids: vec![],
            duration_ms: None,
            query: None,
        };
        let empty_value = serde_json::to_value(&empty).expect("serialize empty PgSessionInfo");
        assert!(empty_value["databaseName"].is_null());
        assert!(empty_value["durationMs"].is_null());
        assert_eq!(empty_value["blockingPids"], serde_json::json!([]));
    }
}

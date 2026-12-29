use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::models::{CellValue, ConnectionId};

/// One column assignment in a staged row update.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAssignment {
    pub column: String,
    pub value: CellValue,
}

/// One row update. `pk_values` aligns positionally with
/// `BatchUpdateRequest.pk_columns`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct RowUpdate {
    pub pk_values: Vec<CellValue>,
    pub assignments: Vec<UpdateAssignment>,
}

/// Atomic batch of parameterized `UPDATE` statements against one table.
///
/// The backend validates this request, executes every statement inside one
/// transaction, and rolls the transaction back if any statement fails or
/// affects anything other than exactly one row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct BatchUpdateRequest {
    pub connection_id: ConnectionId,
    /// Target database for the update. `None` uses the connection default.
    #[serde(default)]
    pub database_name: Option<String>,
    pub schema: Option<String>,
    pub table: String,
    pub pk_columns: Vec<String>,
    pub rows: Vec<RowUpdate>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct BatchUpdateResult {
    /// Number of rows updated, as a decimal string.
    pub rows_updated: String,
}

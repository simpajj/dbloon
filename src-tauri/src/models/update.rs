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

/// One column value in a staged row insert. Columns not listed here are
/// omitted from the INSERT so database defaults and auto-increment keys apply.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct InsertValue {
    pub column: String,
    pub value: CellValue,
}

/// One row insert. An empty `values` list becomes `INSERT ... DEFAULT VALUES`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct RowInsert {
    pub values: Vec<InsertValue>,
}

/// One row delete identified by its primary key values. `pk_values` aligns
/// positionally with `BatchUpdateRequest.pk_columns`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct RowDelete {
    pub pk_values: Vec<CellValue>,
}

/// Atomic batch of parameterized INSERT / UPDATE / DELETE statements against
/// one table.
///
/// The backend validates this request, executes every statement inside one
/// transaction, and rolls the transaction back if any statement fails or
/// affects anything other than exactly one row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct BatchUpdateRequest {
    pub connection_id: ConnectionId,
    /// Target database for the batch. `None` uses the connection default.
    #[serde(default)]
    pub database_name: Option<String>,
    pub schema: Option<String>,
    pub table: String,
    pub pk_columns: Vec<String>,
    /// Parameterized UPDATE statements (one per edited result row).
    #[serde(default)]
    pub rows: Vec<RowUpdate>,
    /// Parameterized INSERT statements (one per staged draft row). Columns
    /// absent from `values` are omitted so defaults/auto-increment keys apply.
    #[serde(default)]
    pub inserts: Vec<RowInsert>,
    /// Parameterized DELETE statements (one per staged deleted row).
    #[serde(default)]
    pub deletes: Vec<RowDelete>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
#[serde(rename_all = "camelCase")]
pub struct BatchUpdateResult {
    /// Number of rows updated, as a decimal string.
    pub rows_updated: String,
    /// Number of rows inserted, as a decimal string.
    pub rows_inserted: String,
    /// Number of rows deleted, as a decimal string.
    pub rows_deleted: String,
}

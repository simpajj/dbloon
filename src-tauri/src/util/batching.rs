//! Row-count / soft-byte-size batch accumulation.
//!
//! Batches contain at most `ROW_BATCH_ROWS` rows and target at most
//! `ROW_BATCH_TARGET_BYTES` estimated bytes. A single row larger than the soft
//! target is emitted by itself and never truncated.

use crate::models::query::{QueryBatch, QueryId, ROW_BATCH_ROWS, ROW_BATCH_TARGET_BYTES};
use crate::models::CellValue;

/// Estimated serialized byte size of one cell, used only for the soft batch target.
pub fn estimate_cell_bytes(value: &CellValue) -> usize {
    match value {
        CellValue::Null => 4,
        CellValue::Bool(_) => 5,
        CellValue::I64(text) => 8 + text.len(),
        CellValue::F64(_) => 8,
        CellValue::Text(text) | CellValue::Json(text) => 8 + text.len(),
        CellValue::Bytes(text) => 8 + text.len(),
    }
}

pub fn estimate_row_bytes(row: &[CellValue]) -> usize {
    row.iter()
        .map(estimate_cell_bytes)
        .fold(0usize, usize::saturating_add)
}

/// Accumulates rows for a single query into contiguous batches.
pub struct BatchBuilder {
    query_id: QueryId,
    rows: Vec<Vec<CellValue>>,
    estimated_bytes: usize,
    next_batch_index: u64,
}

impl BatchBuilder {
    pub fn new(query_id: QueryId) -> Self {
        Self {
            query_id,
            rows: Vec::new(),
            estimated_bytes: 0,
            next_batch_index: 0,
        }
    }

    /// Adds one row and returns zero, one, or two completed batches. Two
    /// batches are only returned when the row itself exceeds the soft byte
    /// target and flushes a preceding partial batch as well.
    pub fn push(&mut self, row: Vec<CellValue>) -> Vec<QueryBatch> {
        let row_bytes = estimate_row_bytes(&row);
        let mut completed = Vec::new();

        if !self.rows.is_empty()
            && (self.rows.len() >= ROW_BATCH_ROWS
                || self.estimated_bytes.saturating_add(row_bytes) > ROW_BATCH_TARGET_BYTES)
        {
            completed.push(self.take_batch());
        }

        self.rows.push(row);
        self.estimated_bytes = self.estimated_bytes.saturating_add(row_bytes);

        if self.rows.len() >= ROW_BATCH_ROWS || self.estimated_bytes >= ROW_BATCH_TARGET_BYTES {
            completed.push(self.take_batch());
        }

        completed
    }

    /// Flushes a non-empty partial batch. Returns `None` when no rows are buffered.
    pub fn finish(&mut self) -> Option<QueryBatch> {
        if self.rows.is_empty() {
            None
        } else {
            Some(self.take_batch())
        }
    }

    fn take_batch(&mut self) -> QueryBatch {
        let rows = std::mem::take(&mut self.rows);
        let batch_index = self.next_batch_index;
        self.next_batch_index += 1;
        self.estimated_bytes = 0;
        QueryBatch {
            query_id: self.query_id.clone(),
            batch_index,
            rows,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::query::{ROW_BATCH_ROWS, ROW_BATCH_TARGET_BYTES};
    use proptest::prelude::*;

    #[test]
    fn batch_rows_are_capped_and_indices_are_contiguous() {
        let mut builder = BatchBuilder::new("q".into());
        let mut batches = Vec::new();
        for i in 0..(ROW_BATCH_ROWS + 1) {
            batches.extend(builder.push(vec![CellValue::from_i64(i as i64)]));
        }
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].batch_index, 0);
        assert_eq!(batches[0].rows.len(), ROW_BATCH_ROWS);
        let last = builder.finish().expect("partial batch");
        assert_eq!(last.batch_index, 1);
        assert_eq!(last.rows.len(), 1);
        assert!(builder.finish().is_none());
    }

    #[test]
    fn oversized_row_is_sent_alone() {
        let mut builder = BatchBuilder::new("q".into());
        let small = vec![CellValue::Text("small".into())];
        assert!(builder.push(small.clone()).is_empty());

        let huge = vec![CellValue::Text("x".repeat(ROW_BATCH_TARGET_BYTES + 1))];
        let batches = builder.push(huge);
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0].batch_index, 0);
        assert_eq!(batches[0].rows.len(), 1);
        assert_eq!(batches[1].batch_index, 1);
        assert_eq!(batches[1].rows.len(), 1);
        assert!(builder.finish().is_none());
    }

    fn cell_strategy() -> impl Strategy<Value = CellValue> {
        prop_oneof![
            Just(CellValue::Null),
            any::<bool>().prop_map(CellValue::Bool),
            any::<i64>().prop_map(CellValue::from_i64),
            (-1000i32..=1000).prop_map(|value| CellValue::from_f64(f64::from(value))),
            (0usize..64).prop_map(|len| CellValue::Text("x".repeat(len))),
            (0usize..32)
                .prop_map(|len| CellValue::Json(format!("{{\"v\":\"{}\"}}", "a".repeat(len)))),
            (0usize..32).prop_map(|len| CellValue::Bytes("A".repeat(len))),
        ]
    }

    fn rows_strategy() -> impl Strategy<Value = Vec<Vec<CellValue>>> {
        prop::collection::vec(prop::collection::vec(cell_strategy(), 0..6), 0..80)
    }

    proptest! {
        #[test]
        fn batching_preserves_rows_and_never_emits_empty_batches(
            rows in rows_strategy()
        ) {
            let mut builder = BatchBuilder::new("q".into());
            let mut batches = Vec::new();
            for row in &rows {
                batches.extend(builder.push(row.clone()));
            }
            if let Some(batch) = builder.finish() {
                batches.push(batch);
            }
            prop_assert!(builder.finish().is_none());

            for (index, batch) in batches.iter().enumerate() {
                prop_assert!(!batch.rows.is_empty());
                prop_assert_eq!(batch.query_id.as_str(), "q");
                prop_assert_eq!(batch.batch_index, index as u64);
                prop_assert!(batch.rows.len() <= ROW_BATCH_ROWS);
                if batch.rows.len() > 1 {
                    let total_bytes = batch
                        .rows
                        .iter()
                        .map(|row| estimate_row_bytes(row))
                        .fold(0usize, usize::saturating_add);
                    prop_assert!(total_bytes <= ROW_BATCH_TARGET_BYTES);
                }
            }

            let flattened: Vec<Vec<CellValue>> = batches
                .iter()
                .flat_map(|batch| batch.rows.iter().cloned())
                .collect();
            prop_assert_eq!(flattened, rows);
        }

        #[test]
        fn oversized_rows_are_emitted_alone_without_truncation(
            prefix_len in 0usize..4,
            huge_len in (ROW_BATCH_TARGET_BYTES + 1)..(ROW_BATCH_TARGET_BYTES + 2048),
            suffix_len in 0usize..4,
        ) {
            let mut rows: Vec<Vec<CellValue>> = (0..prefix_len)
                .map(|index| vec![CellValue::from_i64(index as i64)])
                .collect();
            let huge_row = vec![CellValue::Text("x".repeat(huge_len))];
            rows.push(huge_row.clone());
            rows.extend(
                (0..suffix_len).map(|index| vec![CellValue::from_i64((index + 100) as i64)]),
            );

            let mut builder = BatchBuilder::new("q".into());
            let mut batches = Vec::new();
            for row in &rows {
                batches.extend(builder.push(row.clone()));
            }
            if let Some(batch) = builder.finish() {
                batches.push(batch);
            }
            prop_assert!(builder.finish().is_none());

            for (index, batch) in batches.iter().enumerate() {
                prop_assert!(!batch.rows.is_empty());
                prop_assert_eq!(batch.batch_index, index as u64);
            }

            let flattened: Vec<Vec<CellValue>> = batches
                .iter()
                .flat_map(|batch| batch.rows.iter().cloned())
                .collect();
            prop_assert_eq!(&flattened, &rows);

            let huge_batch = batches
                .iter()
                .find(|batch| batch.rows.iter().any(|row| row == &huge_row))
                .expect("oversized row must be emitted");
            prop_assert_eq!(huge_batch.rows.len(), 1);
            prop_assert_eq!(&huge_batch.rows[0], &huge_row);
        }
    }
}

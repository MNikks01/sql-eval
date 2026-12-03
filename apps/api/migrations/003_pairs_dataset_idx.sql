-- Pair listing filters by dataset and orders by id; without this it scans the primary key across every dataset.
CREATE INDEX pairs_dataset_idx ON pairs (dataset_id, id);

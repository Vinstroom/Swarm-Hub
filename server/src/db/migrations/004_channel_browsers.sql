-- Lote de navegadores abierto al empezar a escuchar un canal ("también abrir navegadores").
ALTER TABLE channels ADD COLUMN browser_batch_id TEXT REFERENCES launch_batches(id) ON DELETE SET NULL;

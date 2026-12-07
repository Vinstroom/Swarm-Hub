-- A qué URL se abrió cada navegador (para saber qué canal debe estar escuchándose) y la última reparación automática
-- que hizo el vigilante de escucha en cada canal.
ALTER TABLE browser_sessions ADD COLUMN target_url TEXT;
ALTER TABLE channels ADD COLUMN guard_note TEXT;
ALTER TABLE channels ADD COLUMN guard_at TEXT;

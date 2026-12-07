-- Contexto que el usuario cuenta de cada canal (quién lo lleva, de qué va…) para que la IA participe con más criterio,
-- y frecuencia con la que escriben los perfiles que lo escuchan.
ALTER TABLE channels ADD COLUMN context TEXT NOT NULL DEFAULT '';
ALTER TABLE channels ADD COLUMN frequency TEXT NOT NULL DEFAULT 'normal' CHECK (frequency IN ('baja','normal','alta'));

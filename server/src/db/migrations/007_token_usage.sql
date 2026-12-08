-- Gasto de tokens por mensaje generado: lo que costó producir ese texto (suma de todos los intentos).
-- Los totales por perfil, canal o transmisión se agregan desde estos valores.

ALTER TABLE profile_bot_logs ADD COLUMN prompt_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE profile_bot_logs ADD COLUMN completion_tokens INTEGER NOT NULL DEFAULT 0;

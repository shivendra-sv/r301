-- 0002_path_prefix — ADR D30 (amends D17). Forward-only and additive (PRD §14).
--
-- `path_prefix` is a URL path segment (`https://r301.dev/<path_prefix>/<slug>`),
-- not `api_keys.prefix`, which stays the 20-char key-lookup prefix (D11).
-- Both columns are nullable with no default, so v0.2.0 code — which never names
-- them — keeps working on this schema (the N−1 invariant), and every existing
-- key and link reads as "no prefix".

ALTER TABLE api_keys ADD COLUMN path_prefix TEXT;  -- copied onto each link the key creates
ALTER TABLE links ADD COLUMN path_prefix TEXT;     -- frozen at creation; PATCH cannot change it

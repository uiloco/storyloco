-- Which space a token reads, so an answer kept for one token serves every token of its space
CREATE TABLE IF NOT EXISTS tokens (token TEXT PRIMARY KEY, space TEXT NOT NULL);

-- A space: the cache version its answers were last read at, a token to ask it with, and a
-- count of every time something of it went stale, which an answer read meanwhile is held to
CREATE TABLE IF NOT EXISTS spaces (
	id TEXT PRIMARY KEY,
	token TEXT NOT NULL,
	cv TEXT,
	epoch INTEGER NOT NULL DEFAULT 0
);

-- What Storyblok calls a space, for the stats page. A table of its own, so running this file
-- over a database made before it adds it: a column added to `spaces` above would not be
CREATE TABLE IF NOT EXISTS names (space TEXT PRIMARY KEY, name TEXT NOT NULL);

-- Storyblok's answer to one read, as it sent it
CREATE TABLE IF NOT EXISTS entries (
	key TEXT PRIMARY KEY,
	space TEXT NOT NULL,
	status INTEGER NOT NULL,
	headers TEXT NOT NULL,
	body TEXT NOT NULL,
	stale INTEGER NOT NULL DEFAULT 0,
	stored INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS entries_space ON entries (space, stale);

-- What each answer is reached by: the tags a publish goes by
CREATE TABLE IF NOT EXISTS tags (
	space TEXT NOT NULL,
	tag TEXT NOT NULL,
	key TEXT NOT NULL,
	PRIMARY KEY (space, tag, key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS tags_key ON tags (key);

-- What happened for a space each hour: how reads were answered, webhooks taken, publishes found
CREATE TABLE IF NOT EXISTS counts (
	space TEXT NOT NULL,
	hour INTEGER NOT NULL,
	what TEXT NOT NULL,
	n INTEGER NOT NULL,
	PRIMARY KEY (space, hour, what)
) WITHOUT ROWID;

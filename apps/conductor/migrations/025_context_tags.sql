-- Tags from a note's front matter, as a JSON array, for `context.mapping` rules by tag.
ALTER TABLE context_notes ADD COLUMN tags_json TEXT;
-- Index every file again at the next start, so notes written before this read their tags.
UPDATE context_notes SET hash = '';

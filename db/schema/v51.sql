-- v51 — indexes behind the two demonstrated sync defects.
--
-- postedFor() joined gl_journal to gl_journal_line by document and account on every lookup; with 3,400 journals that scan
-- was 29 % of the process. The sync also asks for journals by document repeatedly, so the composite key is the useful one.

create index if not exists ix_gl_journal_source on gl_journal(source_kind, source_id);
create index if not exists ix_gl_journal_line_journal on gl_journal_line(journal_id, account_code);

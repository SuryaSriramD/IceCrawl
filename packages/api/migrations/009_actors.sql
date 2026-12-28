alter table jobs drop constraint jobs_type_check;
alter table jobs add constraint jobs_type_check check (type in ('crawl', 'batch', 'extract', 'agent', 'actor'));

-- The dataset of an actor run. The key makes a re-delivered run store each result once.
create table actor_items (
  job_id uuid not null references jobs(id) on delete cascade,
  seq bigserial,
  key text not null,
  item json not null, -- json, not jsonb: it keeps the field order, which is the column order of the CSV export
  primary key (job_id, key)
);
create index actor_items_job_seq_idx on actor_items (job_id, seq);

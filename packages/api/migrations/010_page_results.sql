-- One row per finished page of a job, so a page delivered twice by the queue is counted once.
create table job_page_results (
  job_id uuid not null references jobs(id) on delete cascade,
  url_md5 text not null, -- a URL can be longer than an index entry may be
  primary key (job_id, url_md5)
);

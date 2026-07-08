-- Migration 0001 — initial schema (BUILD_PLAN Step 3)
-- Tables: boxes, cards, checklist, valuations

create table boxes (
  id serial primary key,
  box_number text not null,
  notes text
);

create table cards (
  id serial primary key,
  box_id integer references boxes(id),
  image_front_url text,
  image_back_url text,
  player text,
  team text,
  year integer,
  brand text,
  set_name text,
  card_number text,
  confidence numeric,          -- 0-1, from vision ID
  condition_notes text,        -- free-text from vision
  condition_proxy text,        -- 'poor' | 'good' | 'near_mint' | 'gem_candidate'
  checklist_match boolean default false,
  checklist_category text,     -- 'rookie' | 'hof' | 'star' | 'error' | null
  pairing_flag boolean default false, -- true if front/back don't appear to match
  status text default 'pending', -- 'pending' | 'reviewed' | 'flagged'
  created_at timestamp default now()
);

create table checklist (
  id serial primary key,
  player text,
  year integer,
  brand text,
  set_name text,
  card_number text,
  category text,   -- 'rookie' | 'hof' | 'star' | 'error'
  notes text
);

-- Populated in Phase 2 once SportsCardsPro is subscribed
create table valuations (
  id serial primary key,
  card_id integer references cards(id),
  source text,
  raw_value numeric,
  psa9_value numeric,
  psa10_value numeric,
  spread_ratio numeric,
  queried_at timestamp default now()
);

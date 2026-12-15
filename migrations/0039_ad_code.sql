-- The creative's own name with its tracker code ("…-ADS-597"), for counting copies launched as new posts
-- (landing-page tests re-upload the video, so it gets a new video and post ID; Dec 15). Filled by attribute().
ALTER TABLE ads ADD COLUMN ad_code TEXT;
CREATE INDEX ads_ad_code ON ads(ad_code);

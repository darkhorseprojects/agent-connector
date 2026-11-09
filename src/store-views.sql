CREATE TEMP VIEW request_state AS
SELECT rowid position,*,
  json_extract(admission,'$.persistent') persistent,
  json_extract(admission,'$.context.caller') caller,
  json_extract(admission,'$.context.policy') policy,
  json_extract(admission,'$.context.member') member,
  json_extract(admission,'$.context.message') message,
  json_extract(admission,'$.context.channel') source_channel,
  coalesce(json_extract(facts,'$.thread_ready.channel'),json_extract(admission,'$.context.channel')) channel,
  json_extract(admission,'$.source.replace') replace_previous,
  json_extract(facts,'$.abort_requested.replacement') replacement
FROM requests;

CREATE TEMP VIEW pending AS SELECT * FROM request_state
WHERE (persistent=1 OR caller IS NULL)
  AND ((json_type(facts,'$.abort_requested') IS NOT NULL AND json_type(facts,'$.cancelled') IS NULL)
    OR (json_type(facts,'$.cancelled') IS NULL AND json_type(facts,'$.delivered') IS NULL
      AND json_type(facts,'$.failure') IS NULL AND json_type(facts,'$.observation_lost') IS NULL));

CREATE TEMP VIEW known_messages AS
SELECT message,NULL policy,NULL member,NULL channel FROM deliveries WHERE message IS NOT NULL
UNION ALL
SELECT message,CASE WHEN persistent THEN policy END,CASE WHEN persistent THEN member END,
  CASE WHEN persistent THEN source_channel END FROM request_state;

CREATE TEMP VIEW incidents AS
SELECT r.id request,r.id,j.key kind,json_extract(j.value,'$.at') created_at,j.value data
FROM requests r,json_each(r.facts) j
UNION ALL
SELECT request,key,'delivery',json_extract(error,'$.at'),error FROM deliveries WHERE error IS NOT NULL;

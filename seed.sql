INSERT INTO events VALUES (1,'Summer Concert',timestamp '2027-06-20 20:00' AT TIME ZONE 'Asia/Amman','Asia/Amman')
ON CONFLICT DO NOTHING;
INSERT INTO seats (id,section,row_no,number)
SELECT concat_ws('-',s,r,n), s,r,n
FROM unnest(ARRAY['A','B','C','D','E']) s
CROSS JOIN generate_series(1,10) r CROSS JOIN generate_series(1,10) n
ON CONFLICT DO NOTHING;

LOCK TABLE birbcrew_ts.members IN ACCESS EXCLUSIVE MODE;
CREATE TEMP TABLE retired_image_members ON COMMIT DROP AS
    SELECT owner_id, member_id FROM birbcrew_ts.members WHERE engine = 'image';

DROP TRIGGER erase_image_owner ON birbcrew_ts.devices;
DROP TRIGGER check_image_member ON birbcrew_ts.members;
DROP TRIGGER reject_image_conversation ON birbcrew_ts.conversations;
DROP FUNCTION birbcrew_ts.erase_image_owner(), birbcrew_ts.check_image_member(),
              birbcrew_ts.reject_image_conversation();
DROP TABLE birbcrew_ts.image_pins, birbcrew_ts.image_operations, birbcrew_ts.image_inputs,
           birbcrew_ts.image_models, birbcrew_ts.image_sources;
DROP FUNCTION birbcrew_ts.image_profile(text,text,text);

DO $$
DECLARE
    ref record;
    dependency_exists boolean;
BEGIN
    IF NOT EXISTS (SELECT FROM retired_image_members) THEN RETURN; END IF;
    LOCK TABLE birbcrew_ts.audit_events IN ACCESS EXCLUSIVE MODE;
    ALTER TABLE birbcrew_ts.audit_events DISABLE TRIGGER audit_events_append_only;
    DELETE FROM birbcrew_ts.audit_events a USING retired_image_members r
        WHERE (a.owner_id,a.member_id) = (r.owner_id,r.member_id)
        AND a.event_type = 'member.spawned' AND a.payload->>'engine' = 'image';
    ALTER TABLE birbcrew_ts.audit_events ENABLE TRIGGER audit_events_append_only;
    DELETE FROM birbcrew_ts.agent_creation_receipts a USING retired_image_members r
        WHERE (a.owner_id,a.member_id) = (r.owner_id,r.member_id);
    DELETE FROM birbcrew_ts.agent_metadata a USING retired_image_members r
        WHERE (a.owner_id,a.member_id) = (r.owner_id,r.member_id);

    -- Check all foreign keys, including composite keys and cascading actions.
    FOR ref IN
        SELECT c.conrelid::regclass AS relation,
               string_agg(format('d.%I = m.%I', child.attname, parent.attname), ' AND ') AS predicate
        FROM pg_constraint c
        CROSS JOIN LATERAL unnest(c.conkey,c.confkey) AS keys(child_num,parent_num)
        JOIN pg_attribute child ON child.attrelid=c.conrelid AND child.attnum=keys.child_num
        JOIN pg_attribute parent ON parent.attrelid=c.confrelid AND parent.attnum=keys.parent_num
        WHERE c.contype='f' AND c.confrelid='birbcrew_ts.members'::regclass
        GROUP BY c.oid,c.conrelid
    LOOP
        EXECUTE format('SELECT EXISTS (SELECT FROM %s d JOIN birbcrew_ts.members m ON %s WHERE m.engine=''image'')',
                       ref.relation, ref.predicate) INTO dependency_exists;
        IF dependency_exists THEN RAISE EXCEPTION 'Unexpected image member reference in %', ref.relation; END IF;
    END LOOP;
    ALTER TABLE birbcrew_ts.members DISABLE TRIGGER permanent_member_authority;
    DELETE FROM birbcrew_ts.members m USING retired_image_members r
        WHERE (m.owner_id,m.member_id) = (r.owner_id,r.member_id);
    ALTER TABLE birbcrew_ts.members ENABLE TRIGGER permanent_member_authority;
END $$;
ALTER TABLE birbcrew_ts.members DROP CONSTRAINT members_engine_check,
    ADD CONSTRAINT members_engine_check CHECK (engine IN ('pi','claude','codex','cursor','opencode'));

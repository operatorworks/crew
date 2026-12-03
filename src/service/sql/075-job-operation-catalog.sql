CREATE TABLE birbcrew_ts.job_operation_catalog (
  kind text PRIMARY KEY,
  descriptor jsonb NOT NULL CHECK (jsonb_typeof(descriptor)='object' AND octet_length(descriptor::text)<=65536)
);
INSERT INTO birbcrew_ts.job_operation_catalog(kind,descriptor) VALUES
('command','{"version":1,"name":"run_command","backend":"runtime","capability":"workspace_command","reconciliation":"container_receipt","reservation":"native_result","ownerLinkedRecovery":"same_scope","requestSchemaDigest":"fd747970905b67a6a999f2a5669c68c6cac01274ce33230d7dec4511a92fd28b"}'::jsonb),
('list','{"version":1,"name":"list_files","backend":"runtime","capability":"workspace_read","reconciliation":"container_receipt","reservation":"native_result","ownerLinkedRecovery":"same_scope","requestSchemaDigest":"ee9231ee4c7f87d1dcd0dd16576c8fb5ae6c11b18b6d97663dcf091a6cf01f49"}'::jsonb),
('patch','{"version":1,"name":"patch_file","backend":"runtime","capability":"workspace_write","reconciliation":"container_receipt","reservation":"native_result","ownerLinkedRecovery":"same_scope","requestSchemaDigest":"2c98c1dc35e8bae6ed3f39f9271282dc61e3c7ed43e4763132de31af16ac6347"}'::jsonb),
('read','{"version":1,"name":"read_file","backend":"runtime","capability":"workspace_read","reconciliation":"container_receipt","reservation":"native_result","ownerLinkedRecovery":"same_scope","requestSchemaDigest":"897863eee5390ae453ec566dd9a523e6a0b44a167c78d031c80a0b08988c5da1"}'::jsonb),
('search','{"version":1,"name":"search_files","backend":"runtime","capability":"workspace_read","reconciliation":"container_receipt","reservation":"native_result","ownerLinkedRecovery":"same_scope","requestSchemaDigest":"4af3d20034fd221d80952b2ac465e04054ec4b94eb03a3fdf00eb883aa52f6d3"}'::jsonb),
('write','{"version":1,"name":"write_file","backend":"runtime","capability":"workspace_write","reconciliation":"container_receipt","reservation":"native_result","ownerLinkedRecovery":"same_scope","requestSchemaDigest":"47acd00c63dc936085374752ed077c545123114f66be993ee4f703bfe9f4347f"}'::jsonb);

CREATE FUNCTION birbcrew_ts.protect_job_operation_catalog() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'operation catalog changes require a migration' USING ERRCODE='23514';
END $$;
CREATE TRIGGER job_operation_catalog_sealed BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON birbcrew_ts.job_operation_catalog
  FOR EACH STATEMENT EXECUTE FUNCTION birbcrew_ts.protect_job_operation_catalog();

ALTER TABLE birbcrew_ts.job_operations DROP CONSTRAINT job_operations_kind_check,
  ADD FOREIGN KEY(kind) REFERENCES birbcrew_ts.job_operation_catalog(kind);

\set ON_ERROR_STOP on
-- Run as infrastructure administrator on the dedicated PostgreSQL instance.
-- Issue scoped authentication for the two login roles through the platform secret manager.
SELECT 'CREATE ROLE vexel_live_migrator LOGIN NOINHERIT'
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='vexel_live_migrator') \gexec
SELECT 'CREATE ROLE vexel_live_runtime LOGIN NOINHERIT'
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='vexel_live_runtime') \gexec
SELECT 'CREATE ROLE vexel_live_feed LOGIN NOINHERIT'
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='vexel_live_feed') \gexec
CREATE DATABASE vexel_live OWNER vexel_live_migrator;
REVOKE CONNECT,TEMPORARY ON DATABASE vexel_live FROM PUBLIC;
GRANT CONNECT ON DATABASE vexel_live TO vexel_live_runtime,vexel_live_feed;

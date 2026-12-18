/**
 * typeorm-pglite keeps a process-wide singleton PGlite instance, so true
 * instance-per-app isolation is impossible in one process. Instead each app
 * gets its own Postgres SCHEMA inside the shared instance: identical tables,
 * independent serial sequences, full data isolation.
 */
import { DataSource } from 'typeorm';
import { PGliteDriver, getPGliteInstance } from 'typeorm-pglite';
import { ALL_ENTITIES } from './entities';
import { seed } from './seed';

/**
 * `extra` is merged over the base options, so a spec can turn on TypeORM's
 * query result cache (`{ cache: true }`). synchronize stays on, which also
 * creates the cache table.
 */
export async function createSeededDataSource(
  schema: string,
  extra: Record<string, unknown> = {},
): Promise<DataSource> {
  const pg = await getPGliteInstance();
  await pg.exec(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);

  const ds = new DataSource({
    type: 'postgres',
    driver: new PGliteDriver().driver,
    schema,
    entities: ALL_ENTITIES,
    synchronize: true,
    logging: false,
    ...extra,
  } as any);
  await ds.initialize();
  await seed(ds, schema);
  return ds;
}

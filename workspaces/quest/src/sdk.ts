/**
 * The QuestDB client the connections use, for applications that need it:
 * `import { questdb } from '@leyyo/timeseries-quest/sdk'`. Kept out of the main entry, so importing
 * the driver loads no library; the driver loads it when a connection opens. The only QuestDB
 * client of the process.
 */
export * as questdb from '@questdb/nodejs-client';

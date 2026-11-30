import { ledgerPortSuite } from '@ethosagent/execution-sandbox/conformance';
import { SQLiteSandboxLedger } from '../index';

ledgerPortSuite('SQLiteSandboxLedger', () => new SQLiteSandboxLedger(':memory:'));

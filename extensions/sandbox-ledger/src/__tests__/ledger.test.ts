import { ledgerPortSuite } from '@ethosagent/execution-sandbox/testing';
import { SQLiteSandboxLedger } from '../index';

ledgerPortSuite('SQLiteSandboxLedger', () => new SQLiteSandboxLedger(':memory:'));

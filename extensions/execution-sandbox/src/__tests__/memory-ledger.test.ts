import { ledgerPortSuite } from '../ledger-port-suite';
import { createMemoryLedger } from '../testing';

ledgerPortSuite('memory ledger', () => createMemoryLedger());

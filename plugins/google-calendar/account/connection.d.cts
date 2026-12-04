// Both account adapters implement the same connection-store contract.
export {
  beginConnect, cancelPendingConnect, completeConnect, disconnect, inspectConnection,
  isPendingConnect, readConnectionIdentity, observeConnectionIdentity, withConnection,
} from "../../gmail/account/connection.cjs";

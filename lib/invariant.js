//#region src/invariant.ts
/** Historical Cordis plugin name, retained for configuration compatibility. */
const name = "rollback-invariant";
/** The legacy entry can activate even when the retired service is absent. */
const inject = [];
/** Accept existing plugin configurations without installing resources. */
const apply = (_ctx) => {};
//#endregion
export { apply, inject, name };

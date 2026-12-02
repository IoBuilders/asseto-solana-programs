# hold — Program Reference

Program ID: `J8iq5Qz8tXLswZBbUFHuJukf3jpwEXLGVpvFoPZb2qY3`

> **Diagrams:** [5. Holds & operations](images/Holds&operationsDesign.drawio.png) · [3. Transfer hook](images/TransferHookDesign.drawio.png)

Ports ERC-1996 (Holdable) to this workspace: a holder earmarks part of their balance for a future settlement, and a designated third party — the **escrow**, acting as notary — decides whether it is delivered or given back.

A hold is a **lien, not a custody transfer**: the tokens never leave the holder's token account. The earmarked amount per `(mint, token_account)` is the hook's `AccountCompliance.held_amount` (see [`transfer-hook.md`](transfer-hook.md#state-compliance-registry)), and `transfer-hook::execute` subtracts it from the spendable balance on every transfer, the same way it subtracts `freeze`'s partial-freeze balance. `hold` keeps no copy of it: every change goes through a CPI to `transfer-hook::set_held_amount`, signed by this program's `["registry_writer"]` PDA — the only writer the hook accepts for that field — so there is a single source of truth for the lien. Only `execute_hold` moves tokens, and it does so through `operations::hold_transfer` because the mint's permanent delegate is the only authority that can move tokens without the holder's signature.

Because held tokens stay in the holder's token account, a snapshot attributes them to the holder and `treasury::pay_coupon` pays the holder for them.

---

## Model

| Concept | Who | What they can do |
|---|---|---|
| **holder** | owner of the source token account | `create_hold` against their own balance. Cannot execute, release or reclaim. |
| **controller** | holder of `ROLE_CONTROLLER` | `controller_create_hold` — imposes a hold on someone else's position, with no holder signature. Cannot execute or release it. |
| **escrow** (notary) | any pubkey, chosen per hold | The only signer that can `execute_hold` or `release_hold`. |
| **anyone** | — | `reclaim_hold`, once the expiration has lapsed. |

The escrow is a plain `Pubkey` recorded on the hold — not a token account and not a program authority. Setting it to the holder gives a self-cancellable reserve; setting it to the recipient gives a claim the holder cannot revoke; setting it to a settlement agent gives the ERC-1996 arrangement.

Because a Solana transaction is atomic across multiple signers, two holds with `escrow = holder` on opposite sides of a trade give delivery-versus-payment with no trusted third party: each side signs its own `execute_hold`, both land in one transaction, and neither can execute the other's leg. `expiration` is the only time bound — an execution is valid from creation until it lapses, and there is no preimage condition.

### Lifecycle

```
create_hold / controller_create_hold ──► Active
                                           │
              escrow: execute_hold ────────┼──► tokens to destination, lien reduced
              escrow: release_hold ────────┼──► lien reduced, no tokens move
                                           │      └─ current_amount hits 0 ──► Closed
              anyone (after expiry):       │
                    reclaim_hold ──────────┴──► lien cleared, no tokens move ──► Expired
```

`execute_hold` and `release_hold` both accept a partial `amount`, so a hold can be resolved in several steps and only reaches `Closed` when `current_amount` reaches zero. `Expired` is written by `reclaim_hold`; a hold whose expiration has lapsed but has not been reclaimed is still `Active` on-chain, so off-chain readers derive "expired" from `expiration`.

---

## Gating

One functionality bit, `HOLD_CREATE_HOLD`, covers the whole capability: all five instructions check it. `controller_create_hold` is separated from `create_hold` by the **role**, not by a second bit.

| | `HOLD_CREATE_HOLD` | role | not paused | not deactivated | control list |
|---|---|---|---|---|---|
| `create_hold` | ✔ | — (holder signs) | ✔ | ✔ | — |
| `controller_create_hold` | ✔ | `ROLE_CONTROLLER` | ✔ | ✔ | — |
| `execute_hold` | ✔ | — (escrow signs) | ✔ | ✔ | source + destination |
| `release_hold` | ✔ | — (escrow signs) | — | — | — |
| `reclaim_hold` | ✔ | — (permissionless) | — | — | — |

Neither creation path checks the control list. Compliance is only meaningful at the moment tokens actually move, and creation never moves tokens: the pinned `destination` is optional and may not even exist yet when the hold is created, and `execute_hold` re-validates both source and destination immediately before the CPI regardless. Checking at creation would therefore be redundant when it passes and wrong when it doesn't — a hold against a holder or destination that is later removed from the control list is still a valid commitment, just one `execute_hold` will reject until eligibility is restored (it can still be `release_hold`d or `reclaim_hold`d either way).

The two resolution paths that move no tokens are gated on the functionality bit but not on pause or deactivation, and the asymmetry rests on a property of this workspace: **a mint's functionality mask is fixed for its lifetime.** `asset_configuration_pda.asset_class_version_id` is written once, by `deploy_mint`, and no instruction rewrites it; a finalized `AssetClassVersion` is immutable. So `HOLD_CREATE_HOLD` cannot be turned off under an open hold — if the bit is off, no hold exists on that mint. Pause and deactivation *can* land after holds exist, and deactivation is irreversible, so gating `release_hold` or `reclaim_hold` on them would strand a lien on a holder's balance with no way out.

A single bit for all five also means a hold created by a controller is always resolvable: were `controller_create_hold` gated on a bit of its own, a hold could exist on an asset class whose resolution paths are disabled.

---

## State

### `HoldPosition`

```rust
#[account]
pub struct HoldPosition {
    pub mint: Pubkey,          // 32
    pub token_account: Pubkey, // 32
    pub hold_count: u64,       // 8
    pub bump: u8,              // 1
}

// Seeds: ["hold_position", mint, token_account]
```

| Field | Type | Meaning |
|---|---|---|
| `mint` | `Pubkey` | The mint this position belongs to. Stored first (immediately after the 8-byte discriminator) so `getProgramAccounts` + `memcmp(offset = 8, mint)` can enumerate every position for a mint. |
| `token_account` | `Pubkey` | The token account the holds apply to. Keyed by *token account*, not by owner, because the lien (`AccountCompliance`) and the hook's balance check are keyed that way too. |
| `hold_count` | `u64` | Monotonic counter of holds created against this position, never reset. The id assigned to the next hold is `hold_count + 1`, so the first hold on an account gets `hold_id == 1` — matching `coupon`'s `count + 1` numbering rather than starting at 0. |
| `bump` | `u8` | Bump for the position PDA. |

The position only numbers holds; the lien itself is `AccountCompliance.held_amount`, the sum of `current_amount` across the account's active holds. It is created on the account's first hold and then persists, even once nothing is held: closing it would reset `hold_count` and let a future hold reuse a retired id.

### `Hold`

```rust
#[account]
pub struct Hold {
    pub mint: Pubkey,                 // 32
    pub token_account: Pubkey,        // 32
    pub hold_id: u64,                 // 8
    pub escrow: Pubkey,               // 32
    pub destination: Option<Pubkey>,  // 1 + 32
    pub initial_amount: u64,          // 8
    pub current_amount: u64,          // 8
    pub created_at: i64,              // 8
    pub expiration: i64,              // 8
    pub status: HoldStatus,           // 1
    pub bump: u8,                     // 1
}

// Seeds: ["hold", mint, token_account, hold_id.to_le_bytes()]
```

| Field | Type | Meaning |
|---|---|---|
| `mint` | `Pubkey` | Stored first, same `memcmp(offset = 8)` enumeration pattern as `HoldPosition` and `document::Document`. |
| `token_account` | `Pubkey` | The token account the hold is against. |
| `hold_id` | `u64` | The id this hold was created with; also a PDA seed. |
| `escrow` | `Pubkey` | The notary. Must sign `execute_hold` and `release_hold`. |
| `destination` | `Option<Pubkey>` | Destination *token account*. `Some` pins it at creation, so the holder knows exactly which account can be paid; `None` leaves the choice to the escrow at execution. |
| `initial_amount` | `u64` | The amount at creation. Never changes, so a partially-resolved hold still reports what it was for. |
| `current_amount` | `u64` | What is left to resolve. Reaching zero closes the hold. |
| `created_at` | `i64` | Unix timestamp at creation. |
| `expiration` | `i64` | Unix timestamp. `execute_hold` requires `now < expiration`; `reclaim_hold` requires `now >= expiration`. |
| `status` | `HoldStatus` | `Active` / `Expired` / `Closed`. |
| `bump` | `u8` | Bump for the hold PDA. |

A terminal `Hold` is kept rather than closed: it is the on-chain audit trail for a resolved arrangement, and keeping it means a `hold_id` can never be re-created. The rent is not reclaimable.

---

## Error Codes

```rust
#[error_code]
pub enum ErrorCode {
    ZeroAmount,                    // amount argument is 0
    ExpirationInThePast,           // expiration <= now at creation
    HoldIdMismatch,                // hold_id argument != hold_position.hold_count + 1
    InsufficientAvailableBalance,  // balance − frozen − already held < amount
    NotTheEscrow,                  // signer is not the hold's escrow
    HoldNotActive,                 // hold is already Closed or Expired
    HoldExpired,                   // execute_hold after the expiration
    HoldNotExpired,                // reclaim_hold before the expiration
    AmountExceedsHold,             // amount > current_amount
    DestinationMismatch,           // destination account != the pinned one
    HeldAmountUnderflow,           // AccountCompliance.held_amount < the amount being resolved
}
```

`HeldAmountUnderflow` is unreachable while `held_amount` equals the sum of every active hold's `current_amount`; it exists to fail loudly rather than wrap if that invariant is ever broken.

---

## Shared creation core

`create_hold` and `controller_create_hold` differ only in who authorises them and which event they emit. Everything after the authorisation — the freeze check, the `amount` / `expiration` / `hold_id` validation, the available-balance arithmetic, and the writes to `HoldPosition` and `Hold` — is `pub(crate) fn record_new_hold` in `hold::creation`, which both call. It returns the account's new `held_amount`, which the caller writes through `set_held_amount`. That lien is read by `transfer-hook::execute` and by all three resolution paths, so keeping it in one function is what stops the two creation paths diverging on what "available balance" or "hold count" means.

---

## Instruction: `create_hold` (Operational)

Earmarks `amount` of the caller's token-account balance for `escrow` to resolve, and records the arrangement as a new `Hold`. Moves no tokens.

### Parameters

```rust
hold_id: u64
amount: u64
expiration: i64
escrow: Pubkey
destination: Option<Pubkey>
```

`hold_id` must equal `hold_position.hold_count + 1` — the id for the next hold on this position. It is an argument rather than something the handler reads because the `Hold` PDA is seeded with it: passing it makes the derivation explicit at the call site, and a concurrent hold from the same holder fails with `HoldIdMismatch` instead of landing on a different PDA.

### Preconditions

- `require_not_paused` — the mint must not be paused.
- `require_active` — the mint must not have been deactivated.
- `require_functionality(HOLD_CREATE_HOLD)`.
- `transfer_hook::compliance::account_compliance` — `token_account` must not be fully frozen (`AccountFrozen`).
- `amount > 0` (`ZeroAmount`), `expiration > now` (`ExpirationInThePast`), `hold_id == hold_count + 1` (`HoldIdMismatch`).
- `balance − frozen_balance − held_amount >= amount` (`InsufficientAvailableBalance`).

No control-list check. Compliance is only meaningful when tokens move, and creation never moves tokens — see [Gating](#gating). The full freeze check stays, though: a fully frozen account cannot make a commitment at all, since it cannot fulfil one either.

### Accounts

| Account | Mut | Signer | Type | Notes |
|---|---|---|---|---|
| `payer` | yes | yes | Signer | Funds the `HoldPosition` and `AccountCompliance` (first time only) and the `Hold`. Distinct from `authority` so a wallet can pay rent without holding the holder's signature. |
| `authority` | no | yes | Signer | Must own `token_account` (enforced by `token::authority`). |
| `asset_configuration_pda` | no | no | Account\<AssetConfiguration\> | seeds `["asset_configuration", mint]`, `seeds::program = DEPLOY_PROGRAM_ID`; supplies the asset-class ids. |
| `mint_compliance_pda` | no | no | `AccountLoader<MintCompliance>` | seeds `["mint_compliance", mint]`, `seeds::program = TRANSFER_HOOK_PROGRAM_ID`; `deactivated` must be 0 (checked by `require_active`) |
| `mint` | no | no | InterfaceAccount\<Mint\> | Pause state read by `require_not_paused`. |
| `token_account` | no | no | InterfaceAccount\<TokenAccount\> | The holder's token account; `token::mint = mint`, `token::authority = authority`. Its `amount` is the balance the available-balance check starts from. |
| `token_account_compliance_pda` | yes | no | UncheckedAccount | seeds `["account_compliance", mint, token_account]`, `seeds::program = TRANSFER_HOOK_PROGRAM_ID`; may be empty. Must not be fully frozen; its partially frozen balance and current `held_amount` are subtracted from what is available to hold. Created (if absent) and written by the `set_held_amount` CPI. |
| `hold_position` | yes | no | Account\<HoldPosition\> | seeds `["hold_position", mint, token_account]`; `init_if_needed`. |
| `hold_record` | yes | no | Account\<Hold\> | seeds `["hold", mint, token_account, hold_id]`; `init`. |
| `asset_class_version_pda` | no | no | AccountLoader\<AssetClassVersion\> | seeds `["asset_class_version", config_id, version_id]`, `seeds::program = FACTORY_PROGRAM_ID`; read by `require_functionality`. |
| `registry_writer` | no | no | UncheckedAccount | seeds `["registry_writer"]` (this program); signs the `set_held_amount` CPI. |
| `transfer_hook_program` | no | no | UncheckedAccount | Address-constrained to `TRANSFER_HOOK_PROGRAM_ID`; CPI target. |
| `token_program` | no | no | Interface\<TokenInterface\> | Token-2022. |
| `system_program` | no | no | Program\<System\> | |
| `event_authority` | no | no | UncheckedAccount | Added by `#[event_cpi]`. |
| `program` | no | no | UncheckedAccount | Added by `#[event_cpi]`. |

### Execution

1. Run the preconditions above.
2. Write the position's `mint`, `token_account` and `bump`. The write is unconditional rather than guarded by a "was it just created?" branch: a freshly `init_if_needed`-ed position is all zeroes, and on an existing one the values written are the ones already there, since both derive from the seeds the constraint verified.
3. `hold_count = hold_id`.
4. Write the `Hold` as `Active` with `initial_amount == current_amount == amount`.
5. CPI `transfer-hook::set_held_amount(held_amount + amount)`, signed by `registry_writer`.
6. Emit `HoldCreated` via `emit_cpi!`.

---

## Instruction: `controller_create_hold` (Management)

Earmarks `amount` of another account's token-account balance, with no signature from that holder. Produces the same `Hold` and the same lien as `create_hold`. Moves no tokens.

### Parameters

Identical to `create_hold` — the target position is an account, not a parameter.

```rust
hold_id: u64
amount: u64
expiration: i64
escrow: Pubkey
destination: Option<Pubkey>
```

### Preconditions

`require_role(ROLE_CONTROLLER)` first, then exactly the checks `create_hold` runs — pause, deactivation, `HOLD_CREATE_HOLD`, frozen account, the `amount` / `expiration` / `hold_id` validation, and the available-balance check. No control-list check, for the same reason `create_hold` has none — see [Gating](#gating).

Keeping the freeze check here is a deliberate difference from `operations::controller_transfer`, which skips it because it is a seizure path the hook exempts. A hold is a commitment resolved later by an escrow the controller does not control, and a fully frozen account cannot fulfil any commitment, so a controller cannot create one against it either — it can still seize by `controller_transfer` instead. The available-balance check is not optional either: it is what keeps `frozen + held <= balance` true, and breaking that invariant makes the hook's cover check reject **every** transfer from the account until the escrows unwind.

Pause is checked explicitly, unlike in `controller_transfer` where Token-2022 rejects the inner `transfer_checked` on a paused mint. No tokens move here, so nothing downstream would catch it.

### Accounts

Same as `create_hold` except:

| Account | Mut | Signer | Type | Notes |
|---|---|---|---|---|
| `authority` | no | yes | Signer | Must hold `ROLE_CONTROLLER`. Not required to own `token_account`. |
| `authority_roles_pda` | no | no | AccountLoader\<Roles\> | seeds `["roles", mint, authority]`, `seeds::program = ACCESS_CONTROL_PROGRAM_ID`; read by `require_role`. |
| `token_account` | no | no | InterfaceAccount\<TokenAccount\> | The target holder's token account; `token::mint = mint` only, no `token::authority` constraint. |

`payer` stays separate from `authority`, so a controller can impose a hold without the holder funding the rent.

### Execution

1. `require_role(ROLE_CONTROLLER)`, then the remaining preconditions.
2. `record_new_hold` and the `set_held_amount` CPI — steps 2 to 5 of `create_hold`.
3. Emit `ControllerHoldCreated` via `emit_cpi!`.

---

## Instruction: `execute_hold` (Operational)

Delivers `amount` of the hold to the destination token account. The only instruction in the program that moves tokens.

### Parameters

```rust
hold_id: u64
amount: u64
```

### Preconditions

- `require_not_paused`, `require_active`.
- `escrow` signer matches `hold_record.escrow` (`NotTheEscrow`).
- `status == Active` (`HoldNotActive`), `now < expiration` (`HoldExpired`).
- `0 < amount <= current_amount` (`ZeroAmount` / `AmountExceedsHold`).
- `destination_token` matches `hold_record.destination` when pinned (`DestinationMismatch`).
- `transfer_hook::compliance::verify_transfer_control_mode` (mode from `MintCompliance`) over the source and destination `AccountCompliance`; the source must not be fully frozen (`transfer_hook::compliance::account_compliance`, `AccountFrozen`).
- `require_locked_balance_covered(source_token, record.total_locked())` — `frozen_balance + held_amount` from the same `account_compliance` read, with the executed `amount` still inside `held_amount`.

### Why compliance is re-checked here

`transfer-hook::execute` returns `Ok(())` immediately when the transfer authority is the `permanent_delegate` PDA, so `operations::controller_transfer` can seize tokens regardless of compliance. An execution routed through the same delegate inherits that exemption, which would let a hold deliver tokens to a unlisted account. `execute_hold` therefore calls the *same* linked-in functions the hook calls (`transfer_hook::compliance::verify_transfer_control_mode`, `transfer_hook::compliance::account_compliance`, `transfer_hook::compliance::require_locked_balance_covered`, `transfer_hook::compliance::require_active`, `common::require_not_paused`) — a second call site, not a second copy of the logic.

`require_functionality(TRANSFER_HOOK_EXECUTE)` is the one hook check *not* mirrored: `execute_hold` gates on `HOLD_CREATE_HOLD`, so a hold stays resolvable on an asset class that permits holds but not ordinary transfers.

Both source and destination are re-validated on every execution, so a destination that was in the control list at creation and removed from it before execution fails here.

### Accounts

20 accounts, including the `#[event_cpi]` pair:

| Account | Mut | Signer | Type | Notes |
|---|---|---|---|---|
| `escrow` | yes | yes | Signer | Must equal `hold_record.escrow`. Also the `payer` of the `set_held_amount` CPI (the record already exists, so it pays nothing). |
| `asset_configuration_pda` | no | no | Account\<AssetConfiguration\> | seeds `["asset_configuration", mint]`, `seeds::program = DEPLOY_PROGRAM_ID`. |
| `mint` | no | no | InterfaceAccount\<Mint\> | |
| `source_token` | yes | no | InterfaceAccount\<TokenAccount\> | Debited by the CPI. |
| `destination_token` | yes | no | InterfaceAccount\<TokenAccount\> | Credited by the CPI. |
| `hold_record` | yes | no | Account\<Hold\> | seeds `["hold", mint, source_token, hold_id]`. |
| `hold_authority` | no | no | UncheckedAccount | seeds `["hold_authority", mint]`; signs the `operations::hold_transfer` CPI via `invoke_signed`. |
| `operations_authority` | no | no | UncheckedAccount | seeds `["permanent_delegate", mint]`, `seeds::program = OPERATIONS_PROGRAM_ID`; the authority that actually moves the tokens. |
| `operations_program` | no | no | UncheckedAccount | address = `OPERATIONS_PROGRAM_ID`; target of the CPI. |
| `asset_class_version_pda` | no | no | AccountLoader\<AssetClassVersion\> | seeds `["asset_class_version", config_id, version_id]`, `seeds::program = FACTORY_PROGRAM_ID`. |
| `source_account_compliance_pda` | yes | no | UncheckedAccount | seeds `["account_compliance", mint, source_token]`, `seeds::program = TRANSFER_HOOK_PROGRAM_ID`. Read by `transfer_hook::compliance::account_compliance` and `transfer_hook::compliance::verify_transfer_control_mode`, written by the `set_held_amount` CPI, and forwarded to `operations`. |
| `destination_account_compliance_pda` | no | no | UncheckedAccount | seeds `["account_compliance", mint, destination_token]`, `seeds::program = TRANSFER_HOOK_PROGRAM_ID`; may be empty. Read by `transfer_hook::compliance::verify_transfer_control_mode` and forwarded to `operations`. |
| `extra_account_meta_list` | no | no | UncheckedAccount | seeds `["extra-account-metas", mint]`, `seeds::program = TRANSFER_HOOK_PROGRAM_ID`; forwarded to `operations`. |
| `mint_compliance_pda` | no | no | `AccountLoader<MintCompliance>` | seeds `["mint_compliance", mint]`, `seeds::program = TRANSFER_HOOK_PROGRAM_ID`; `deactivated` must be 0 (checked by `require_active`); also forwarded to `operations` for the hook metalist. |
| `transfer_hook_program` | no | no | UncheckedAccount | Address-constrained; target of the `set_held_amount` CPI and forwarded to `operations` for the hook metalist. |
| `registry_writer` | no | no | UncheckedAccount | seeds `["registry_writer"]` (this program); signs the `set_held_amount` CPI. |
| `token_2022_program` | no | no | Program\<Token2022\> | |
| `system_program` | no | no | Program\<System\> | Required by `set_held_amount`'s `init_if_needed`. |
| `event_authority`, `program` | no | no | UncheckedAccount | Added by `#[event_cpi]`. |

Token-2022 resolves the full `ExtraAccountMetaList` even though the hook then bypasses its checks, so every metalist entry must be forwarded through to `operations` — see [`transfer-hook.md`](transfer-hook.md#module-hook_accounts).

### Execution

1. Run the preconditions above.
2. Read `transfer_hook::compliance::account_compliance(source)` and assert `balance >= frozen_balance + held_amount` — the pre-debit restatement of the hook's post-debit cover check (the executed `amount` is still part of `held_amount`), re-checked here because a partial freeze landing after the hold was created can shrink what the balance covers.
3. CPI `transfer-hook::set_held_amount(held_amount − amount)`, signed by `registry_writer`, and decrement `current_amount`; set `Closed` if it reaches zero. The lien is written before the transfer so the accounting is correct for anything downstream that reads it.
4. CPI `operations::hold_transfer`, signed by `hold_authority`.
5. Emit `HoldExecuted` via `emit_cpi!`.

---

## Instruction: `release_hold` (Operational)

Gives `amount` of the hold back to the holder by dropping that much of the lien. Moves no tokens.

### Parameters

```rust
hold_id: u64
amount: u64
```

### Preconditions

- `require_functionality(HOLD_CREATE_HOLD)`.
- `escrow` signer matches `hold_record.escrow` (`NotTheEscrow`).
- `status == Active` (`HoldNotActive`).
- `0 < amount <= current_amount` (`ZeroAmount` / `AmountExceedsHold`).

No pause, deactivation or time gate — releasing only removes a restriction on the holder's own balance, so blocking it could only strand a lien. See [Gating](#gating).

### Accounts

| Account | Mut | Signer | Type | Notes |
|---|---|---|---|---|
| `escrow` | yes | yes | Signer | Must equal `hold_record.escrow`. Also the `payer` of the `set_held_amount` CPI (the record already exists, so it pays nothing). |
| `mint` | no | no | UncheckedAccount | Address only — a seed component; tied to the hold by the `hold_record` seeds. |
| `asset_configuration_pda` | no | no | Account\<AssetConfiguration\> | seeds `["asset_configuration", mint]`, `seeds::program = DEPLOY_PROGRAM_ID`. |
| `asset_class_version_pda` | no | no | AccountLoader\<AssetClassVersion\> | seeds `["asset_class_version", config_id, version_id]`, `seeds::program = FACTORY_PROGRAM_ID`. |
| `token_account` | no | no | UncheckedAccount | Address only — a seed component. |
| `account_compliance_pda` | yes | no | UncheckedAccount | seeds `["account_compliance", mint, token_account]`, `seeds::program = TRANSFER_HOOK_PROGRAM_ID`. `held_amount` read by `transfer_hook::compliance::account_compliance` and written by the `set_held_amount` CPI. |
| `hold_record` | yes | no | Account\<Hold\> | seeds `["hold", mint, token_account, hold_id]`. |
| `registry_writer` | no | no | UncheckedAccount | seeds `["registry_writer"]` (this program); signs the `set_held_amount` CPI. |
| `transfer_hook_program` | no | no | UncheckedAccount | Address-constrained to `TRANSFER_HOOK_PROGRAM_ID`; CPI target. |
| `system_program` | no | no | Program\<System\> | Required by `set_held_amount`'s `init_if_needed`. |
| `event_authority`, `program` | no | no | UncheckedAccount | Added by `#[event_cpi]`. |

`mint` and `token_account` are `UncheckedAccount`s used purely as seed components — nothing is read off either, and there is no token program in the struct, because nothing moves.

### Execution

1. Run the preconditions above.
2. CPI `transfer-hook::set_held_amount(held_amount − amount)` (`HeldAmountUnderflow` if it would go negative), `current_amount -= amount`; set `Closed` if it reaches zero.
3. Emit `HoldReleased` via `emit_cpi!`.

---

## Instruction: `reclaim_hold` (Operational)

Clears an expired hold's remaining lien, restoring the holder's full spending power. Permissionless.

### Parameters

```rust
hold_id: u64
```

### Preconditions

- `require_functionality(HOLD_CREATE_HOLD)`.
- `status == Active` (`HoldNotActive`).
- `now >= expiration` (`HoldNotExpired`).

Same gating as `release_hold`.

### Accounts

Identical to `release_hold` with `caller: Signer` (mut) in place of `escrow`. `caller` proves nothing — it is the fee payer (and the `set_held_amount` payer), and it is recorded on the event. Anyone can reclaim, so an unresponsive escrow cannot leave a lapsed hold in place.

### Execution

1. Run the preconditions above.
2. CPI `transfer-hook::set_held_amount(held_amount − current_amount)`, `current_amount = 0`, `status = Expired`.
3. Emit `HoldReclaimed` via `emit_cpi!`.

---

## Events

All five are emitted via `emit_cpi!`.

| Event | Emitted by | Fields |
|---|---|---|
| `HoldCreated` | `create_hold` | `mint`, `token_account`, `hold_id`, `escrow`, `destination`, `amount`, `expiration` |
| `ControllerHoldCreated` | `controller_create_hold` | the same, plus `controller` |
| `HoldExecuted` | `execute_hold` | `mint`, `token_account`, `hold_id`, `escrow`, `destination`, `amount`, `remaining_amount` |
| `HoldReleased` | `release_hold` | `mint`, `token_account`, `hold_id`, `escrow`, `amount`, `remaining_amount` |
| `HoldReclaimed` | `reclaim_hold` | `mint`, `token_account`, `hold_id`, `caller`, `amount` |

`HoldExecuted` and `HoldReleased` carry `remaining_amount` so an indexer can track `current_amount` without re-reading the account.

A controller-imposed hold gets its own event rather than a `controller` field on `HoldCreated`, so an indexer can distinguish the two creation paths without reading the `Hold` account — which records no creator.

---

## Linked-in helpers

One reader in `transfer_hook::compliance` gives every caller "balance minus every lien":

```rust
transfer_hook::compliance::account_compliance(account_compliance_pda: &AccountInfo) -> Result<AccountCompliance>
// .is_fully_frozen(), .frozen_balance, .held_amount, .total_locked()
```

It reads the hook's `AccountCompliance` once — both freeze sides and the hold lien — and returns all zeroes when the record does not exist, so a caller can pass the account unconditionally and mints that never use holds or freezes keep working. `transfer-hook::execute`, `execute_hold`, the creation paths and the release paths all read through it; the result's `total_locked()` goes straight to `transfer_hook::compliance::require_locked_balance_covered` — see [`docs/transfer-hook.md`](transfer-hook.md#function-account_compliance). It loads through `AccountLoader::try_from`, so the owner check is not skipped.

---

## Interaction with the rest of the workspace

**`transfer-hook`.** Owns the lien: `AccountCompliance.held_amount`, written only through `set_held_amount` signed by this program's `registry_writer`. `execute` reads it from the source's `AccountCompliance` (metalist index 6, already there for the freeze and control-list checks) with `transfer_hook::compliance::account_compliance` and asserts `balance_post >= frozen + held`. Holds therefore add no metalist entry: `hold` is not in the list at all.

**`operations`.** Owns the Auxiliary instruction `hold_transfer`, callable only by the `["hold_authority", mint]` PDA — see [`operations.md`](operations.md).

**Every caller that forwards the hook block** (`transfer::batch_transfer`, `operations::controller_transfer`, `operations::hold_transfer`, and clients sending a bare `transfer_checked`) appends the 5 accounts of `transfer_hook::hook_accounts::HookAccounts` — see [`transfer-hook.md`](transfer-hook.md#module-hook_accounts).

**The paths the hook does not cover enforce the lien themselves.** `operations::controller_transfer` signs as the permanent delegate, which the hook exempts, and `operations::burn` / `batch_burn` fire no hook at all. All three call `transfer_hook::compliance::require_hold_covered` (`balance >= held + amount`) before moving or destroying tokens, so none of them can push `held` above the balance and leave holds unexecutable. A partial freeze is deliberately *not* part of that check — see [`operations.md`](operations.md#the-hold-lien-on-these-paths).

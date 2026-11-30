use anchor_lang::prelude::*;
use bytemuck::Zeroable;
use common::{pda_seeds, CommonError};
use spl_token_2022_interface::extension::StateWithExtensions;
use spl_token_2022_interface::state::Account as TokenAccountState;
use std::cell::Ref;

use crate::state::{
    AccountCompliance, MintCompliance, TRANSFER_MODE_BLACKLIST, TRANSFER_MODE_WHITELIST,
};

pub fn require_active(mint_compliance: Ref<MintCompliance>) -> Result<()> {
    require!(!mint_compliance.is_deactivated(), CommonError::Deactivated);
    Ok(())
}

/// For an `account_compliance_pda` arriving through `remaining_accounts`, where no
/// `seeds` constraint applies: without it a caller could have one account's record
/// read in place of another's.
pub fn verify_account_compliance_pda(
    account_compliance_pda: &AccountInfo,
    token_account: &Pubkey,
    mint: &Pubkey,
) -> Result<()> {
    let (expected, _) = Pubkey::find_program_address(
        &pda_seeds::account_compliance_seeds(mint, token_account),
        &crate::ID,
    );
    require_keys_eq!(
        account_compliance_pda.key(),
        expected,
        CommonError::AccountCompliancePdaMismatch
    );
    Ok(())
}

#[derive(Default, Clone, Copy)]
pub struct FreezeStatus {
    pub fully_frozen: bool,
    pub frozen_balance: u64,
}

/// An absent `AccountCompliance` means nothing was ever recorded for the account, so
/// it reads as all zeros.
pub fn account_compliance<'info>(
    account_compliance_pda: &'info AccountInfo<'info>,
) -> Result<AccountCompliance> {
    if account_compliance_pda.data_is_empty() {
        return Ok(AccountCompliance::zeroed());
    }
    let loader = AccountLoader::<AccountCompliance>::try_from(account_compliance_pda)?;
    let record = *loader.load()?;
    Ok(record)
}

pub fn freeze_status<'info>(
    account_compliance_pda: &'info AccountInfo<'info>,
) -> Result<FreezeStatus> {
    let record = account_compliance(account_compliance_pda)?;
    Ok(FreezeStatus {
        fully_frozen: record.is_fully_frozen(),
        frozen_balance: record.frozen_balance,
    })
}

pub fn in_control_list<'info>(account_compliance_pda: &'info AccountInfo<'info>) -> Result<bool> {
    Ok(account_compliance(account_compliance_pda)?.is_in_control_list())
}

/// `transfer_mode` is `MintCompliance.transfer_mode`; every account in
/// `account_compliance_pdas` must satisfy it (no mode set = no restriction).
pub fn verify_transfer_control_mode<'info>(
    transfer_mode: u8,
    account_compliance_pdas: &[&'info AccountInfo<'info>],
) -> Result<()> {
    match transfer_mode {
        TRANSFER_MODE_WHITELIST => {
            for pda in account_compliance_pdas {
                require!(in_control_list(pda)?, CommonError::NotWhitelisted);
            }
        }
        TRANSFER_MODE_BLACKLIST => {
            for pda in account_compliance_pdas {
                require!(!in_control_list(pda)?, CommonError::Blacklisted);
            }
        }
        _ => {}
    }
    Ok(())
}

/// `total_locked` comes from `AccountCompliance::total_locked`; the hook calls this
/// post-debit and `execute_hold` pre-debit — see docs/transfer-hook.md.
pub fn require_locked_balance_covered(
    token_account: &AccountInfo,
    total_locked: u64,
) -> Result<()> {
    let token_data = token_account.try_borrow_data()?;
    let token_state = StateWithExtensions::<TokenAccountState>::unpack(&token_data)
        .map_err(|_| error!(CommonError::InsufficientUnfrozenBalance))?;
    require!(
        token_state.base.amount >= total_locked,
        CommonError::InsufficientUnfrozenBalance
    );
    Ok(())
}

/// Pre-debit check for the paths Token-2022 runs no transfer hook on: asserts
/// `balance >= held + amount`, so taking `amount` out of the account still leaves
/// every hold executable. Deliberately ignores the partial-freeze balance — see
/// docs/operations.md and docs/transfer-hook.md.
pub fn require_hold_covered<'info>(
    token_account: &AccountInfo,
    account_compliance_pda: &'info AccountInfo<'info>,
    amount: u64,
) -> Result<()> {
    let token_data = token_account.try_borrow_data()?;
    let token_state = StateWithExtensions::<TokenAccountState>::unpack(&token_data)
        .map_err(|_| error!(CommonError::InsufficientSpendableBalance))?;

    let required = account_compliance(account_compliance_pda)?
        .held_amount
        .checked_add(amount)
        .ok_or(CommonError::InsufficientSpendableBalance)?;

    require!(
        token_state.base.amount >= required,
        CommonError::InsufficientSpendableBalance
    );

    Ok(())
}

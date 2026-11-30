use anchor_lang::prelude::*;
use common::program_ids::TRANSFER_HOOK_PROGRAM_ID;
use common::{pda_seeds, pda_utils};
use transfer_hook::compliance::account_compliance;
use transfer_hook::cpi::accounts::SetHeldAmount;

use crate::errors::ErrorCode;

/// Writes `AccountCompliance.held_amount` through `transfer-hook::set_held_amount`,
/// signed by this program's `registry_writer` PDA (the only writer the hook accepts).
pub(crate) struct RegistryWriter<'a, 'info> {
    pub registry_writer: &'a AccountInfo<'info>,
    pub bump: u8,
    pub mint: &'a AccountInfo<'info>,
}

impl<'info> RegistryWriter<'_, 'info> {
    pub(crate) fn set_held_amount(
        &self,
        payer: &AccountInfo<'info>,
        system_program: &AccountInfo<'info>,
        token_account: &AccountInfo<'info>,
        account_compliance_pda: &AccountInfo<'info>,
        held_amount: u64,
    ) -> Result<()> {
        let signer_seeds =
            pda_utils::build_pda_signer_seeds(pda_seeds::registry_writer_seeds(), &self.bump);
        transfer_hook::cpi::set_held_amount(
            CpiContext::new_with_signer(
                TRANSFER_HOOK_PROGRAM_ID,
                SetHeldAmount {
                    registry_writer: self.registry_writer.clone(),
                    payer: payer.clone(),
                    account_compliance_pda: account_compliance_pda.clone(),
                    mint: self.mint.clone(),
                    token_account: token_account.clone(),
                    system_program: system_program.clone(),
                },
                &[signer_seeds.as_slice()],
            ),
            held_amount,
        )
    }
}

/// The account's lien once `amount` of one of its holds stops being held.
pub(crate) fn held_amount_after_release<'info>(
    account_compliance_pda: &'info AccountInfo<'info>,
    amount: u64,
) -> Result<u64> {
    account_compliance(account_compliance_pda)?
        .held_amount
        .checked_sub(amount)
        .ok_or(error!(ErrorCode::HeldAmountUnderflow))
}

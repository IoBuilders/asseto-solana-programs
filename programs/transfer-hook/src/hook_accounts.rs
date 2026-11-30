use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};

pub const HOOK_FORWARDED_ACCOUNT_COUNT: usize = 5;

/// Field order is the wire order Token-2022 matches positionally against
/// `transfer-hook`'s metalist — do not reshuffle.
pub struct HookAccounts<'a, 'info> {
    pub extra_account_meta_list: &'a AccountInfo<'info>,
    pub transfer_hook_program: &'a AccountInfo<'info>,
    pub mint_compliance_pda: &'a AccountInfo<'info>,
    pub source_account_compliance_pda: &'a AccountInfo<'info>,
    pub destination_account_compliance_pda: &'a AccountInfo<'info>,
}

impl<'a, 'info> HookAccounts<'a, 'info> {
    pub fn ordered(&self) -> [&'a AccountInfo<'info>; HOOK_FORWARDED_ACCOUNT_COUNT] {
        // Destructured so a new field fails to compile until it is placed here.
        let Self {
            extra_account_meta_list,
            transfer_hook_program,
            mint_compliance_pda,
            source_account_compliance_pda,
            destination_account_compliance_pda,
        } = *self;
        [
            extra_account_meta_list,
            transfer_hook_program,
            mint_compliance_pda,
            source_account_compliance_pda,
            destination_account_compliance_pda,
        ]
    }

    pub fn append_metas(&self, transfer_ix: &mut Instruction) {
        for account in self.ordered() {
            transfer_ix
                .accounts
                .push(AccountMeta::new_readonly(*account.key, false));
        }
    }

    /// Must always accompany [`Self::append_metas`].
    pub fn append_infos(&self, infos: &mut Vec<AccountInfo<'info>>) {
        for account in self.ordered() {
            infos.push(account.clone());
        }
    }
}

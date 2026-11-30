use anchor_lang::prelude::*;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum HoldStatus {
    Active,
    Expired,
    Closed,
}

/// Per-account hold numbering. The lien itself is `AccountCompliance.held_amount`
/// in the transfer hook.
#[account]
#[derive(Debug, InitSpace)]
pub struct HoldPosition {
    pub mint: Pubkey,
    pub token_account: Pubkey,
    /// Count of holds created against this position, never reset. The id
    /// assigned to the next hold is `hold_count + 1`, so the first hold gets
    /// `hold_id == 1` (mirrors `coupon`'s `count + 1` numbering).
    pub hold_count: u64,
    pub bump: u8,
}

#[account]
#[derive(Debug, InitSpace)]
pub struct Hold {
    pub mint: Pubkey,
    pub token_account: Pubkey,
    pub hold_id: u64,
    pub escrow: Pubkey,
    pub destination: Option<Pubkey>,
    pub initial_amount: u64,
    pub current_amount: u64,
    pub created_at: i64,
    pub expiration: i64,
    pub status: HoldStatus,
    pub bump: u8,
}

// Prices. Decided 11 Dec 2026: the pricing doc credit list (card unlock 5, AI screen 3).
// One business credit = ₹1 before 18% GST. Change prices here only.

export type Action =
  | 'job_post'
  | 'card_unlock'
  | 'ai_screen'
  | 'ai_interview_text'
  | 'interview_slot'
  | 'wa_utility'
  | 'wa_marketing'
  | 'voice_interview_10min'
  | 'skills_check'
  | 'boost_urgent'
  | 'boost_featured'
  | 'boost_same_day'
  | 'extra_seat'
  | 'bulk_screen';

export const CREDIT_PRICES: Record<Action, number> = {
  job_post: 99, // job post, 30 days (after the free one each month)
  card_unlock: 5,
  ai_screen: 3,
  ai_interview_text: 39,
  interview_slot: 10, // slot booking with 3 reminders
  wa_utility: 1,
  wa_marketing: 3,
  voice_interview_10min: 149, // never from discounted pack credits (enforced later with voice)
  skills_check: 199,
  boost_urgent: 149,
  boost_featured: 299,
  boost_same_day: 499,
  extra_seat: 299,
  bulk_screen: 5, // agency bulk screen, per resume; no free allowance
};

/** Bulk screen and invite: 5 credits per resume (500 per 100). */
export const BULK_SCREEN_PER_RESUME = 5;

/** Agency plans (business plan): client workspaces each plan allows. Referral partners have none. */
export const AGENCY_PLANS: Record<string, { name: string; workspaces: number; monthlyPaise: number }> = {
  starter: { name: 'Starter', workspaces: 5, monthlyPaise: 2999_00 },
  pro: { name: 'Pro', workspaces: 20, monthlyPaise: 7999_00 },
  white_label: { name: 'White-label', workspaces: 1000, monthlyPaise: 14999_00 },
  referral: { name: 'Referral partner', workspaces: 0, monthlyPaise: 0 },
};
/** College free tier: students who can join one college. */
export const COLLEGE_FREE_STUDENTS = 2500;
/** Partner revenue share on what referred businesses pay, before GST (business plan: 15 to 20%). */
export const PARTNER_SHARE_PCT = 15;

/**
 * Free employer allowance each IST calendar month: enough for one real hire, then credits.
 * Decided 16 Dec 2026 (growth audit): the old allowance (3 posts, 50 unlocks, 50 WhatsApp
 * messages, 20 slots, 5 screens) was worth 812 credits a month and covered a micro employer's
 * whole hiring, so almost nobody needed a pack. One typical hire uses about 254 credits
 * (1 post, 15 unlocks, 10 screens, 5 slots); this allowance covers the start of it.
 * Interview slot credits are only kept when the candidate came, so free slots are cheap to give.
 * WhatsApp hiring updates are included in the actions above and never charged per message.
 */
export const FREE_MONTHLY_QUOTA: Partial<Record<Action, number>> = {
  job_post: 1,
  card_unlock: 15,
  interview_slot: 5,
  ai_screen: 3,
};

/** Credits the free allowance is worth each month (for the landing page and the admin view). */
export function freeQuotaCredits(): number {
  return (Object.entries(FREE_MONTHLY_QUOTA) as [Action, number][]).reduce((s, [a, n]) => s + n * CREDIT_PRICES[a], 0);
}

export const LABELS: Record<Action, string> = {
  job_post: 'Job post (30 days)',
  card_unlock: 'Unlock a candidate card',
  ai_screen: 'AI screen, per resume',
  ai_interview_text: 'AI text interview',
  interview_slot: 'Interview slot with 3 reminders',
  wa_utility: 'WhatsApp update message',
  wa_marketing: 'WhatsApp promotion message',
  voice_interview_10min: 'AI voice interview, 10 minutes',
  skills_check: 'Skills check, per role',
  boost_urgent: 'Urgent boost, 3 days',
  boost_featured: 'Featured boost, 7 days',
  boost_same_day: 'Same-day hire boost',
  extra_seat: 'Extra team seat, per month',
  bulk_screen: 'Bulk AI screen, per resume',
};

export type Pack = { id: string; name: string; pricePaise: number; credits: number };
export const PACKS: Pack[] = [
  { id: 'mini', name: 'Mini', pricePaise: 499_00, credits: 500 },
  { id: 'starter', name: 'Starter', pricePaise: 1000_00, credits: 1100 },
  { id: 'growth', name: 'Growth', pricePaise: 2500_00, credits: 2900 },
  { id: 'scale', name: 'Scale', pricePaise: 5000_00, credits: 6000 },
  { id: 'bulk', name: 'Bulk', pricePaise: 10000_00, credits: 12500 },
];

export const GST_RATE = 0.18;
/** Paid credits last 12 months; bonus and earned credits 3 months. */
export const PAID_EXPIRY_DAYS = 365;
export const BONUS_EXPIRY_DAYS = 90;
/** Refunds above this need the founder's approval (blueprint guardrail). */
export const REFUND_APPROVAL_THRESHOLD_CREDITS = 500;
/** Reserved interview credits are released this long after a no-show. */
export const NO_SHOW_RELEASE_HOURS = 48;

/** ₹588.82 style, from paise. */
export const rupees = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: paise % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;

export function packById(id: string) {
  return PACKS.find((p) => p.id === id);
}

export function priceList() {
  return {
    credit_value_inr: 1,
    gst_rate: GST_RATE,
    actions: (Object.keys(CREDIT_PRICES) as Action[]).map((a) => ({
      action: a,
      label: LABELS[a],
      credits: CREDIT_PRICES[a],
      free_per_month: FREE_MONTHLY_QUOTA[a] ?? 0,
    })),
    bulk_screen_per_resume: BULK_SCREEN_PER_RESUME,
    packs: PACKS.map((p) => ({ ...p, price_inr: p.pricePaise / 100, gst_inr: Math.round(p.pricePaise * GST_RATE) / 100 })),
  };
}

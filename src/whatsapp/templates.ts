// The WhatsApp templates Resumix has in WhatsApp Manager, read from Vezly on 11 Dec 2026.
// Meta holds the approved wording; `text` is the dry-run preview and the free-form fallback used
// inside the 24-hour window while a template is still pending. Names, parameter order, categories
// and buttons must match Meta exactly. Do not invent names here: a template that is not in this
// list cannot be sent. New templates are submitted in Vezly by Vinoth, then added here.

export type Category = 'authentication' | 'utility' | 'marketing' | 'service';

export type TemplateDef = {
  category: Category;
  /** 'approved' templates can be sent at any time; 'pending' ones only as a reply inside 24 hours. */
  status: 'approved' | 'pending';
  /** Body variables {{1}}, {{2}}, ... in order. */
  params: string[];
  /** Quick-reply buttons in order. Their payloads are set per message (OutMessage.buttonIds). */
  buttons: string[];
  text: (p: string[]) => string;
};

const t = (category: Category, status: TemplateDef['status'], params: string[], buttons: string[], text: TemplateDef['text']): TemplateDef =>
  ({ category, status, params, buttons, text });

export const TEMPLATES: Record<string, TemplateDef> = {
  // Approved
  resumix_login_otp: t('authentication', 'approved', ['code'], [], ([c]) => `${c} is your Resumix sign-in code. It expires in 10 minutes. Do not share it.`),
  resumix_interview_booked: t('utility', 'approved', ['employer', 'role', 'time'], ['Change time'], ([e, r, w]) => `Your interview with ${e} for ${r} is booked for ${w}.`),
  // 16 Dec 2026 growth audit: these five are about the candidate's own application or the employer's
  // own account, so they belong in utility (₹0.115) not marketing (₹0.8631). All Resumix templates were
  // deleted in Vezly on 13 Dec, so every template here must be filed again before launch.
  resumix_result_selected: t('utility', 'approved', ['employer', 'role'], [], ([e, r]) => `Congratulations! ${e} has selected you for ${r}.`),
  resumix_result_not_selected: t('utility', 'approved', ['employer', 'role'], ['See jobs'], ([e, r]) => `${e} has chosen another candidate for ${r}. Thank you for coming to the interview.`),
  resumix_shortlist_ready: t('utility', 'approved', ['role', 'count', 'top', 'reason'], [], ([r, n, top, why]) => `Your shortlist for ${r} is ready: ${n} candidates. Top pick: ${top}, ${why}.`),
  resumix_new_job_match: t('marketing', 'approved', ['role', 'area', 'salary'], ['See job', 'Stop job alerts'], ([r, a, s]) => `New job for you: ${r} in ${a}, ${s}.`),
  resumix_candidate_confirmed: t('utility', 'approved', ['name', 'role', 'time'], ['See card', 'Reschedule'], ([n, r, w]) => `${n} confirmed the interview for ${r} at ${w}.`),
  resumix_candidate_cant_make_it: t('utility', 'approved', ['name', 'role', 'time'], ['Pick new time', 'Skip', 'Next candidate'], ([n, r, w]) => `${n} can't make the interview for ${r} at ${w}.`),
  resumix_verification_needs_more: t('utility', 'approved', ['business'], ['Send again', 'Talk to us'], ([b]) => `We need one more document to verify ${b}.`),
  resumix_low_credits: t('utility', 'approved', ['balance'], ['Top up', 'See balance'], ([b]) => `Your Resumix balance is ${b} credits.`),
  resumix_finish_screen: t('utility', 'approved', ['role', 'employer'], ['Start screen', 'Not interested'], ([r, e]) => `Finish your short screen for ${r} at ${e} so they can see your answers.`),
  resumix_card_unlocked: t('utility', 'approved', ['employer', 'role'], ['See job'], ([e, r]) => `${e} opened your card for ${r} and may call you.`),
  resumix_campus_drive: t('marketing', 'approved', ['college', 'date', 'count'], ['Book slot', 'Not now'], ([c, d, n]) => `${c} has a campus drive on ${d} with ${n} students.`),
  resumix_partner_payout: t('utility', 'approved', ['amount', 'period'], ['See earnings'], ([a, p]) => `Your Resumix partner payout of ${a} for ${p} is on its way.`),
  // Pending with Meta on 11 Dec
  resumix_interview_reminder: t('utility', 'pending', ['employer', 'role', 'time'], ["I'm ready", "I can't make it"], ([e, r, w]) => `Reminder: your interview with ${e} for ${r} is at ${w}.`),
  resumix_new_applicants: t('utility', 'pending', ['count', 'role'], ['See cards', 'Book interview'], ([n, r]) => `${n} new applicants for ${r}.`),
  resumix_employer_verified: t('utility', 'pending', ['business'], ['Post a job'], ([b]) => `${b} is verified on Resumix. You can post jobs now.`),
  resumix_interview_details: t('utility', 'pending', ['role', 'employer', 'details'], ['Change time'], ([r, e, d]) => `Interview details for ${r} at ${e}: ${d}`),
  resumix_offer_confirm: t('utility', 'pending', ['employer', 'role', 'date'], ['Accept', 'Decline'], ([e, r, d]) => `${e} has offered you ${r}, starting ${d}.`),
  resumix_campus_employer_request: t('utility', 'pending', ['employer', 'roles'], ['Approve', 'Reject'], ([e, r]) => `${e} wants to hire your students for ${r}.`),
  resumix_report_ready: t('utility', 'pending', ['kind', 'for'], ['See report'], ([k, f]) => `Your ${k} report for ${f} is ready.`),
  resumix_payment_receipt: t('utility', 'pending', ['amount', 'credits', 'balance'], ['See balance'], ([a, c, b]) => `Payment of ${a} received. ${c} credits added. Balance: ${b} credits.`),
};

/** A pending template counts as approved once its name is listed in WA_TEMPLATES_APPROVED. */
export function isApproved(name: string, extraApproved: string[] = []): boolean {
  const def = TEMPLATES[name];
  return !!def && (def.status === 'approved' || extraApproved.includes(name));
}

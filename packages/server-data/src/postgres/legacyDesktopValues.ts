import { clientEmailSchema, isoDateSchema, type BusinessReportingProfile, type ServerProduct } from '@billme/server-core';

/**
 * Desktop releases up to v0.4.0 checked neither dates nor required texts; an empty due date was even the default of a
 * new invoice. This version refuses such a record on every read, and one record blocks its whole list, so the import
 * fills the gaps.
 */
export const legacyDay = (value: string | null | undefined, fallback: string): string => {
  const day = (value ?? '').trim().slice(0, 10);
  return isoDateSchema.safeParse(day).success ? day : fallback;
};

export const legacyOptionalDay = (value: string | null | undefined): string | undefined => legacyDay(value, '') || undefined;

export const legacyText = (value: string | null | undefined, placeholder: string): string => value?.trim() ? value : placeholder;

export const addDays = (day: string, days: number): string => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

export const isLegacyEmailUsable = (email: string): boolean => clientEmailSchema.shape.email.safeParse(email).success;

/** Throws with the record and the field in the message when a record would be refused on every read. */
export const assertReadable = <T>(
  schema: { safeParse(value: unknown): { success: boolean; error?: { issues: Array<{ path: Array<string | number>; message: string }> } } },
  record: T,
  label: string,
): T => {
  const issue = schema.safeParse(record).error?.issues[0];
  if (issue) throw new Error(`IMPORT_RECORD_INVALID:${label}: ${issue.path.join('.')} ${issue.message}`);
  return record;
};

type LegacySettings = {
  company?: { name?: string };
  finance?: { registerCourt?: string };
  legal?: { taxAccountingMethod?: string; paymentTermsDays?: number };
  businessReportingProfile?: BusinessReportingProfile;
};

/**
 * v0.4.0 never asked for legal form and Gewinnermittlung. Pro always kept double-entry books, Lite an EÜR, so that is
 * what the data continues with; the Pro setup opens once to have the legal form and the chart confirmed.
 */
export const withLegacyReportingProfile = (settingsJson: string, product: ServerProduct, chart: 'SKR03' | 'SKR04'): string => {
  const settings = JSON.parse(settingsJson) as LegacySettings;
  if (settings.businessReportingProfile) return settingsJson;
  const vatMethod = settings.legal?.taxAccountingMethod === 'ist' ? 'ist' : 'soll';
  const base = { jurisdiction: 'DE', fiscalYearStart: '01-01', vatMethod } as const;
  if (product === 'lite') {
    return JSON.stringify({ ...settings, businessReportingProfile: { ...base, legalForm: 'sole_proprietor', profitDetermination: 'eur' } });
  }
  const corporation = /GmbH|HRB/i.test(`${settings.company?.name ?? ''} ${settings.finance?.registerCourt ?? ''}`);
  return JSON.stringify({
    ...settings,
    businessReportingProfile: {
      ...base,
      legalForm: corporation ? 'gmbh' : 'sole_proprietor',
      profitDetermination: 'double_entry',
      ...(corporation ? { hgbSizeClass: 'small' } : {}),
      chart,
    },
    onboardingDraftSaved: true,
  });
};

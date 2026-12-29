/**
 * @fileoverview The countries NPPES records a practice under, and how a `country_code` input
 * reads against them.
 * @module services/nppes/country-codes
 *
 * The registry answers a two-letter code it doesn't list with an empty page, not an error, so
 * only its own list tells "no practice there" from "no such code". That list is not ISO 3166-1:
 * it has no code for Serbia, Montenegro, South Sudan, or the parts of the former Netherlands
 * Antilles, and it lists the US territories as states of `US`.
 */

/**
 * Every code on the list, by its name there. Source: `countries` in the reference data that
 * https://npiregistry.cms.hhs.gov/help-api/country loads, 237 codes as of 2026-12-28. Read
 * live that day, 148 of them had a practice, 88 had none, and `US` answers only beside
 * another criterion.
 */
export const COUNTRY_NAMES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    AD: 'Andorra',
    AE: 'United Arab Emirates',
    AF: 'Afghanistan',
    AG: 'Antigua and Barbuda',
    AI: 'Anguilla',
    AL: 'Albania',
    AM: 'Armenia',
    AN: 'Netherlands Antilles',
    AO: 'Angola',
    AQ: 'Antarctica',
    AR: 'Argentina',
    AT: 'Austria',
    AU: 'Australia',
    AW: 'Aruba',
    AX: 'Aland Islands',
    AZ: 'Azerbaijan',
    BA: 'Bosnia and Herzegovina',
    BB: 'Barbados',
    BD: 'Bangladesh',
    BE: 'Belgium',
    BF: 'Burkina Faso',
    BG: 'Bulgaria',
    BH: 'Bahrain',
    BI: 'Burundi',
    BJ: 'Benin',
    BM: 'Bermuda',
    BN: 'Brunei Darussalam',
    BO: 'Bolivia',
    BR: 'Brazil',
    BS: 'Bahamas',
    BT: 'Bhutan',
    BV: 'Bouvet Island',
    BW: 'Botswana',
    BY: 'Belarus',
    BZ: 'Belize',
    CA: 'Canada',
    CC: 'Cocos (Keeling) Islands',
    CD: 'Congo, The Democratic Republic of the',
    CF: 'Central African Republic',
    CG: 'Congo',
    CH: 'Switzerland',
    CI: 'Ivory Coast',
    CK: 'Cook Islands',
    CL: 'Chile',
    CM: 'Cameroon',
    CN: 'China',
    CO: 'Colombia',
    CR: 'Costa Rica',
    CS: 'Serbia and Montenegro',
    CU: 'Cuba',
    CV: 'Cape Verde',
    CX: 'Christmas Island',
    CY: 'Cyprus',
    CZ: 'Czech Republic',
    DE: 'Germany',
    DJ: 'Djibouti',
    DK: 'Denmark',
    DM: 'Dominica',
    DO: 'Dominican Republic',
    DZ: 'Algeria',
    EC: 'Ecuador',
    EE: 'Estonia',
    EG: 'Egypt',
    EH: 'Western Sahara',
    ER: 'Eritrea',
    ES: 'Spain',
    ET: 'Ethiopia',
    FI: 'Finland',
    FJ: 'Fiji',
    FK: 'Falkland Islands (Malvinas)',
    FO: 'Faroe Islands',
    FR: 'France',
    GA: 'Gabon',
    GB: 'Great Britain',
    GD: 'Grenada',
    GE: 'Georgia',
    GF: 'French Guiana',
    GG: 'Guernsey',
    GH: 'Ghana',
    GI: 'Gibraltar',
    GL: 'Greenland',
    GM: 'Gambia',
    GN: 'Guinea',
    GP: 'Guadeloupe',
    GQ: 'Equatorial Guinea',
    GR: 'Greece',
    GS: 'South Georgia and the South Sandwich Islands',
    GT: 'Guatemala',
    GW: 'Guinea-Bissau',
    GY: 'Guyana',
    HK: 'Hong Kong',
    HM: 'Heard Island and McDonald Islands',
    HN: 'Honduras',
    HR: 'Croatia',
    HT: 'Haiti',
    HU: 'Hungary',
    ID: 'Indonesia',
    IE: 'Ireland',
    IL: 'Israel',
    IM: 'Isle Of Man',
    IN: 'India',
    IO: 'British Indian Ocean Territory',
    IQ: 'Iraq',
    IR: 'Iran, Islamic Republic of',
    IS: 'Iceland',
    IT: 'Italy',
    JE: 'Jersey',
    JM: 'Jamaica',
    JO: 'Jordan',
    JP: 'Japan',
    KE: 'Kenya',
    KG: 'Kyrgyzstan',
    KH: 'Cambodia',
    KI: 'Kiribati',
    KM: 'Comoros',
    KN: 'Saint Kitts and Nevis',
    KP: "Korea, Democratic People's Republic of",
    KR: 'Korea, Republic of',
    KW: 'Kuwait',
    KY: 'Cayman Islands',
    KZ: 'Kazakhstan',
    LA: "Lao People's Democratic Republic",
    LB: 'Lebanon',
    LC: 'Saint Lucia',
    LI: 'Liechtenstein',
    LK: 'Sri Lanka',
    LR: 'Liberia',
    LS: 'Lesotho',
    LT: 'Lithuania',
    LU: 'Luxembourg',
    LV: 'Latvia',
    LY: 'Libyan Arab Jamahiriya',
    MA: 'Morocco',
    MC: 'Monaco',
    MD: 'Moldova, Republic of',
    MG: 'Madagascar',
    MK: 'Macedonia, The Former Yugoslav Republic of',
    ML: 'Mali',
    MM: 'Myanmar',
    MN: 'Mongolia',
    MO: 'Macao',
    MQ: 'Martinique',
    MR: 'Mauritania',
    MS: 'Montserrat',
    MT: 'Malta',
    MU: 'Mauritius',
    MV: 'Maldives',
    MW: 'Malawi',
    MX: 'Mexico',
    MY: 'Malaysia',
    MZ: 'Mozambique',
    NA: 'Namibia',
    NC: 'New Caledonia',
    NE: 'Niger',
    NF: 'Norfolk Island',
    NG: 'Nigeria',
    NI: 'Nicaragua',
    NL: 'Netherlands',
    NO: 'Norway',
    NP: 'Nepal',
    NR: 'Nauru',
    NU: 'Niue',
    NZ: 'New Zealand',
    OM: 'Oman',
    PA: 'Panama',
    PE: 'Peru',
    PF: 'French Polynesia',
    PG: 'Papua New Guinea',
    PH: 'Philippines',
    PK: 'Pakistan',
    PL: 'Poland',
    PM: 'Saint Pierre and Miquelon',
    PN: 'Pitcairn',
    PS: 'Palestinian Territory, Occupied',
    PT: 'Portugal',
    PW: 'Palau',
    PY: 'Paraguay',
    QA: 'Qatar',
    RE: 'Reunion',
    RO: 'Romania',
    RU: 'Russian Federation',
    RW: 'Rwanda',
    SA: 'Saudi Arabia',
    SB: 'Solomon Islands',
    SC: 'Seychelles',
    SD: 'Sudan',
    SE: 'Sweden',
    SG: 'Singapore',
    SH: 'Saint Helena',
    SI: 'Slovenia',
    SJ: 'Svalbard and Jan Mayen',
    SK: 'Slovakia',
    SL: 'Sierra Leone',
    SM: 'San Marino',
    SN: 'Senegal',
    SO: 'Somalia',
    SR: 'Suriname',
    ST: 'Sao Tome and Principe',
    SV: 'El Salvador',
    SY: 'Syrian Arab Republic',
    SZ: 'Swaziland',
    TC: 'Turks and Caicos Islands',
    TD: 'Chad',
    TF: 'French Southern Territories',
    TG: 'Togo',
    TH: 'Thailand',
    TJ: 'Tajikistan',
    TK: 'Tokelau',
    TL: 'Timor-Leste',
    TM: 'Turkmenistan',
    TN: 'Tunisia',
    TO: 'Tonga',
    TR: 'Turkey',
    TT: 'Trinidad and Tobago',
    TV: 'Tuvalu',
    TW: 'Taiwan',
    TZ: 'Tanzania, United Republic of',
    UA: 'Ukraine',
    UG: 'Uganda',
    UM: 'United States Minor Outlying Islands',
    US: 'United States',
    UY: 'Uruguay',
    UZ: 'Uzbekistan',
    VA: 'Holy See (Vatican City State)',
    VC: 'Saint Vincent and the Grenadines',
    VE: 'Venezuela',
    VG: 'Virgin Islands, British',
    VN: 'Viet Nam',
    VU: 'Vanuatu',
    WF: 'Wallis and Futuna',
    WS: 'Samoa',
    XK: 'Kosovo',
    YE: 'Yemen',
    YT: 'Mayotte',
    ZA: 'South Africa',
    ZM: 'Zambia',
    ZW: 'Zimbabwe',
  }),
);

/** Jurisdictions the registry lists as states of `US`, by state code. */
const LISTED_AS_STATES: ReadonlyMap<string, string> = new Map([
  ['AS', 'American Samoa'],
  ['FM', 'Micronesia'],
  ['GU', 'Guam'],
  ['MH', 'the Marshall Islands'],
  ['MP', 'the Northern Mariana Islands'],
  ['PR', 'Puerto Rico'],
  ['VI', 'the US Virgin Islands'],
]);

/** ISO codes newer than the registry's list, by the listed country their territory was part of. */
const FORMERLY_PART_OF: ReadonlyMap<string, string> = new Map([
  ['BQ', 'AN'],
  ['CW', 'AN'],
  ['ME', 'CS'],
  ['RS', 'CS'],
  ['SS', 'SD'],
  ['SX', 'AN'],
]);

/** What callers send for a listed country beyond its registry and CLDR names, folded. */
const OTHER_NAMES: ReadonlyMap<string, string> = new Map([
  ['usa', 'US'],
  ['unitedstatesofamerica', 'US'],
  ['en', 'GB'],
  ['england', 'GB'],
  ['scotland', 'GB'],
  ['wales', 'GB'],
  ['northernireland', 'GB'],
]);

/** A `country_code` input: the listed country it names, or why no search can use it. */
export type CountryReading =
  | {
      kind: 'listed';
      code: string;
      name: string;
      /** The value as the caller wrote it, trimmed. */
      sent: string;
    }
  | { kind: 'unlisted'; message: string; recovery: string };

/** Letters alone, without accents or case, so `Cote d'Ivoire` and `Côte d’Ivoire` compare equal. */
function folded(name: string): string {
  // Unattached marks go before normalizing, which would otherwise reorder long runs of them.
  return name
    .replaceAll('&', 'and')
    .replace(/\P{L}/gu, '')
    .normalize('NFD')
    .replace(/\P{L}/gu, '')
    .toLowerCase();
}

/** The code whose registry or CLDR English name this is, listed or not. */
function codeNamed(name: string): string | undefined {
  const wanted = folded(name);
  if (!wanted) return;
  const cldr = new Intl.DisplayNames('en', { type: 'region', fallback: 'none' });
  return (
    OTHER_NAMES.get(wanted) ??
    [...COUNTRY_NAMES.keys(), ...LISTED_AS_STATES.keys(), ...FORMERLY_PART_OF.keys()].find(
      (code) =>
        folded(COUNTRY_NAMES.get(code) ?? '') === wanted || folded(cldr.of(code) ?? '') === wanted,
    )
  );
}

/** A code with its registry name, e.g. `"CA" (Canada)`. */
function labeled(code: string): string {
  return `"${code}" (${COUNTRY_NAMES.get(code)})`;
}

/** What to send instead of a value that is no listed code. */
function recoveryFor(sent: string): string {
  const upper = sent.toUpperCase();
  const code = LISTED_AS_STATES.has(upper) || FORMERLY_PART_OF.has(upper) ? upper : codeNamed(sent);
  if (code === undefined) {
    return `country_code takes a two-letter code from the registry's country list, such as ${labeled('CA')}, ${labeled('MX')}, or ${labeled('GB')}. A US state goes in state. For a place with no code there, search by city without country_code.`;
  }
  const territory = LISTED_AS_STATES.get(code);
  if (territory) {
    return `The registry lists ${territory} as a state of US: send state "${code}" with a name, city, postal_code, or specialty, and leave out country_code. Some practices in US territories are recorded under country_code "UM" instead.`;
  }
  const former = FORMERLY_PART_OF.get(code);
  return former
    ? `The registry's list is older than that code: send ${labeled(former)}, or search by city without country_code.`
    : `Send the two-letter code ${labeled(code)}.`;
}

/**
 * Read a `country_code` input, trimmed and in any case; blank reads as absent. `UK` is `GB`,
 * the one listed country it can mean.
 */
export function readCountryCode(input: string | undefined): CountryReading | undefined {
  const sent = input?.trim();
  if (!sent) return;
  const upper = sent.toUpperCase();
  const code = upper === 'UK' ? 'GB' : upper;
  const name = COUNTRY_NAMES.get(code);
  if (name) return { kind: 'listed', code, name, sent };
  return {
    kind: 'unlisted',
    message: `country_code ${JSON.stringify(sent)} is not a code on the registry's country list.`,
    recovery: recoveryFor(sent),
  };
}

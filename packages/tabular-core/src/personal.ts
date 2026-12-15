// P4: names that look like personal data are refused unless the dataset document acknowledges them. It is a
// warning against accidents. It cannot show that data is free of personal information, and no text may say so.

const PERSONAL = new Set([
  'email',
  'mail',
  'phone',
  'telephone',
  'tel',
  'mobile',
  'fax',
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'token',
  'secret',
  'apikey',
  'birth',
  'birthday',
  'birthdate',
  'dob',
  'address',
  'addr',
  'street',
  'postcode',
  'zipcode',
  'passport',
  'ssn',
  'iban',
  'salary',
  'surname',
  'firstname',
  'lastname',
  'fullname',
  'givenname',
  'familyname',
  'ip',
  'ipaddress',
  'creditcard',
  'cardnumber',
  'cvv',
]);

/**
 * Lower-case words of a name: split at everything but letters and digits, at lower-to-upper case changes, at the
 * end of an acronym ("SSNNumber" → ssn, number) and between letters and digits ("email2" → email, 2).
 */
export function nameWords(name: string): string[] {
  const spaced = name
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .replace(/(\p{L})(\p{N})/gu, '$1 $2')
    .replace(/(\p{N})(\p{L})/gu, '$1 $2');
  return spaced
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0);
}

/** True when a word of `name`, or two neighbouring words joined ("first_name"), is a personal-data word. */
export function looksPersonal(name: string): boolean {
  const words = nameWords(name);
  return words.some((word, i) => PERSONAL.has(word) || (i > 0 && PERSONAL.has(`${words[i - 1]}${word}`)));
}

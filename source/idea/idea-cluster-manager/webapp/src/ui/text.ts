// Sentence case for labels the kit draws (DESIGN.md: sentence case everywhere).

// Capitalized words that are names, so they keep their capital mid-label.
const NAMES = new Set(['Windows', 'Linux', 'Lustre', 'Amazon', 'Ubuntu', 'Rocky', 'Red', 'Hat', 'Explorer', 'Cognito', 'Directory', 'Active', 'Kerberos', 'Okta', 'Graviton', 'Intel', 'Nvidia', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December',
    // month abbreviations: "Cost, Dec" names a month, it is not "Cost, dec"
    'Jan', 'Feb', 'Mar', 'Apr', 'Jun', 'Jul', 'Aug', 'Sep', 'Sept', 'Oct', 'Nov', 'Dec']);

/** "Created On" to "Created on", "IDEA Session Id" to "IDEA session ID". Acronyms and names keep their case. */
export function sentenceCase(text: string): string {
    let first = true;
    return text.replace(/[A-Za-z][A-Za-z0-9]*/g, word => {
        if (first) {
            first = false;
            return word === 'Id' ? 'ID' : word;
        }
        if (word === 'Id' || word === 'Ids') return word === 'Id' ? 'ID' : 'IDs';
        // only a plain capitalized word drops its capital: AWS, macOS, GiB and names stay
        return /^[A-Z][a-z]+$/.test(word) && !NAMES.has(word) ? word.toLowerCase() : word;
    });
}

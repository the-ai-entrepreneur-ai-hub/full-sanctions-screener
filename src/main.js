import { Actor, log } from 'apify';
import fetch from 'node-fetch';
import { XMLParser } from 'fast-xml-parser';
import http from 'http';

// ============================================================================
// SANCTIONS LIST URLS
// ============================================================================

const LIST_URLS = {
    ofac: 'https://www.treasury.gov/ofac/downloads/sdn.xml',
    eu: 'https://webgate.ec.europa.eu/fsd/fsf/public/files/xmlFullSanctionsList_1_1/content?token=dG9rZW4tMjAxNw',
    un: 'https://scsanctions.un.org/resources/xml/en/consolidated.xml',
    uk: 'https://ofsistorage.blob.core.windows.net/publishlive/2022format/ConList.csv',
};

const LIST_NAMES = {
    ofac: 'OFAC_SDN',
    eu: 'EU',
    un: 'UN',
    uk: 'UK_OFSI',
};

// ============================================================================
// IN-MEMORY CACHE (24-hour TTL)
// ============================================================================

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const cache = {
    ofac: { entries: [], lastUpdated: null, fetchedAt: 0, recordCount: 0 },
    eu: { entries: [], lastUpdated: null, fetchedAt: 0, recordCount: 0 },
    un: { entries: [], lastUpdated: null, fetchedAt: 0, recordCount: 0 },
    uk: { entries: [], lastUpdated: null, fetchedAt: 0, recordCount: 0 },
};

function isCacheValid(listKey) {
    return cache[listKey].fetchedAt > 0 && (Date.now() - cache[listKey].fetchedAt) < CACHE_TTL_MS;
}

// ============================================================================
// FUZZY MATCHING UTILITIES
// ============================================================================

/** Normalize a name for comparison: lowercase, strip punctuation, collapse whitespace */
function normalizeName(name) {
    if (!name) return '';
    return name
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Levenshtein distance between two strings */
function levenshtein(a, b) {
    const m = a.length;
    const n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;

    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;

    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            dp[i][j] = Math.min(
                dp[i - 1][j] + 1,
                dp[i][j - 1] + 1,
                dp[i - 1][j - 1] + cost,
            );
        }
    }
    return dp[m][n];
}

/** Levenshtein similarity (0-1) */
function levenshteinSimilarity(a, b) {
    const maxLen = Math.max(a.length, b.length);
    if (maxLen === 0) return 1;
    return 1 - levenshtein(a, b) / maxLen;
}

/** Soundex encoding */
function soundex(name) {
    if (!name) return '';
    const s = name.toUpperCase().replace(/[^A-Z]/g, '');
    if (s.length === 0) return '';

    const map = {
        B: '1', F: '1', P: '1', V: '1',
        C: '2', G: '2', J: '2', K: '2', Q: '2', S: '2', X: '2', Z: '2',
        D: '3', T: '3',
        L: '4',
        M: '5', N: '5',
        R: '6',
    };

    let result = s[0];
    let lastCode = map[s[0]] || '';

    for (let i = 1; i < s.length && result.length < 4; i++) {
        const code = map[s[i]] || '';
        if (code && code !== lastCode) {
            result += code;
        }
        lastCode = code || lastCode;
    }

    return result.padEnd(4, '0');
}

/** Dice coefficient on bigrams */
function diceSimilarity(a, b) {
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;

    const bigrams1 = new Map();
    for (let i = 0; i < a.length - 1; i++) {
        const bg = a.substring(i, i + 2);
        bigrams1.set(bg, (bigrams1.get(bg) || 0) + 1);
    }

    let intersection = 0;
    for (let i = 0; i < b.length - 1; i++) {
        const bg = b.substring(i, i + 2);
        const count = bigrams1.get(bg) || 0;
        if (count > 0) {
            bigrams1.set(bg, count - 1);
            intersection++;
        }
    }

    return (2 * intersection) / (a.length - 1 + b.length - 1);
}

/** Token overlap similarity (Jaccard on words) */
function tokenSimilarity(a, b) {
    const tokensA = new Set(a.split(/\s+/).filter(Boolean));
    const tokensB = new Set(b.split(/\s+/).filter(Boolean));
    if (tokensA.size === 0 || tokensB.size === 0) return 0;

    let intersection = 0;
    for (const t of tokensA) {
        if (tokensB.has(t)) intersection++;
    }
    return intersection / Math.max(tokensA.size, tokensB.size);
}

/**
 * Compute composite match score between query and candidate name.
 * Returns 0-1 score combining Levenshtein, Dice, Soundex, and token overlap.
 */
function computeMatchScore(queryNorm, candidateNorm, fuzzyMatch) {
    if (!queryNorm || !candidateNorm) return 0;

    // Exact match
    if (queryNorm === candidateNorm) return 1.0;

    if (!fuzzyMatch) {
        // Strict mode: only exact or substring
        if (candidateNorm.includes(queryNorm) || queryNorm.includes(candidateNorm)) {
            const shorter = Math.min(queryNorm.length, candidateNorm.length);
            const longer = Math.max(queryNorm.length, candidateNorm.length);
            return shorter / longer;
        }
        return 0;
    }

    // Fuzzy: combine multiple signals
    const levSim = levenshteinSimilarity(queryNorm, candidateNorm);
    const diceSim = diceSimilarity(queryNorm, candidateNorm);
    const tokenSim = tokenSimilarity(queryNorm, candidateNorm);

    // Soundex bonus
    const queryWords = queryNorm.split(/\s+/).filter(Boolean);
    const candidateWords = candidateNorm.split(/\s+/).filter(Boolean);
    let soundexBonus = 0;
    if (queryWords.length > 0 && candidateWords.length > 0) {
        // Compare last names (last word) via soundex
        const qLast = soundex(queryWords[queryWords.length - 1]);
        const cLast = soundex(candidateWords[candidateWords.length - 1]);
        if (qLast && cLast && qLast === cLast) {
            soundexBonus = 0.1;
        }
    }

    // Weighted composite
    const score = Math.min(1.0,
        levSim * 0.35 +
        diceSim * 0.35 +
        tokenSim * 0.2 +
        soundexBonus,
    );

    return score;
}

// ============================================================================
// SANCTIONS LIST PARSERS
// ============================================================================

const xmlParser = new XMLParser({
    ignoreAttributes: false,
    isArray: (name) => [
        'sdnEntry', 'program', 'aka', 'address', 'id', 'dateOfBirthItem', 'placeOfBirthItem',
        'sanctionEntity', 'nameAlias', 'identification', 'birthdate', 'citizenship',
        'INDIVIDUAL', 'ENTITY',
    ].includes(name),
});

/** Parse OFAC SDN XML */
function parseOfacSdn(xmlText) {
    const parsed = xmlParser.parse(xmlText);
    const sdnList = parsed?.sdnList;
    if (!sdnList) throw new Error('Invalid OFAC SDN XML structure');

    const publishDate = sdnList?.publshInformation?.Publish_Date || 'Unknown';
    const entries = (sdnList.sdnEntry || []).map((entry) => {
        const firstName = entry.firstName || '';
        const lastName = entry.lastName || '';
        const fullName = firstName ? `${firstName} ${lastName}` : lastName;

        const programs = [];
        if (entry.programList?.program) {
            const progs = Array.isArray(entry.programList.program) ? entry.programList.program : [entry.programList.program];
            programs.push(...progs);
        }

        const aliases = [];
        if (entry.akaList?.aka) {
            const akas = Array.isArray(entry.akaList.aka) ? entry.akaList.aka : [entry.akaList.aka];
            for (const aka of akas) {
                const akaName = aka.firstName ? `${aka.firstName} ${aka.lastName || ''}`.trim() : (aka.lastName || '');
                if (akaName) aliases.push(akaName);
            }
        }

        return {
            list: 'OFAC_SDN',
            name: fullName,
            normalizedName: normalizeName(fullName),
            type: (entry.sdnType || 'unknown').toLowerCase(),
            programs,
            aliases,
            normalizedAliases: aliases.map(normalizeName),
            details: {
                uid: entry.uid,
                title: entry.title || undefined,
                dateOfBirth: entry.dateOfBirthList?.dateOfBirthItem?.[0]?.dateOfBirth || undefined,
                placeOfBirth: entry.placeOfBirthList?.placeOfBirthItem?.[0]?.placeOfBirth || undefined,
                remarks: entry.remarks || undefined,
            },
        };
    });

    return { entries, lastUpdated: publishDate };
}

/** Parse EU Consolidated Sanctions XML */
function parseEuSanctions(xmlText) {
    const parsed = xmlParser.parse(xmlText);
    const root = parsed?.export;
    if (!root) throw new Error('Invalid EU sanctions XML structure');

    const generationDate = root['@_generationDate'] || root['@_generationdate'] || 'Unknown';
    const entries = [];

    const sanctionEntities = root?.sanctionEntity || [];
    for (const entity of sanctionEntities) {
        const nameAliases = entity.nameAlias || [];
        const names = Array.isArray(nameAliases) ? nameAliases : [nameAliases];

        const primaryName = names.find((n) => n['@_nameStatus'] === 'primary' || n['@_nameStatus'] === 'PRIMARY')
            || names[0];

        if (!primaryName) continue;

        const wholeName = primaryName['@_wholeName'] || '';
        const firstName = primaryName['@_firstName'] || '';
        const lastName = primaryName['@_lastName'] || primaryName['@_familyName'] || '';
        const fullName = wholeName || (firstName ? `${firstName} ${lastName}` : lastName);

        if (!fullName) continue;

        const aliases = names
            .filter((n) => n !== primaryName)
            .map((n) => n['@_wholeName'] || `${n['@_firstName'] || ''} ${n['@_lastName'] || n['@_familyName'] || ''}`.trim())
            .filter(Boolean);

        const subjectType = entity['@_designationDetails']
            || (entity.subjectType?.['@_code'] || entity['@_logicalId'] || '');

        const programmes = [];
        if (entity.regulation) {
            const regs = Array.isArray(entity.regulation) ? entity.regulation : [entity.regulation];
            for (const reg of regs) {
                const prog = reg['@_programme'] || reg['@_regulationType'] || '';
                if (prog && !programmes.includes(prog)) programmes.push(prog);
            }
        }

        entries.push({
            list: 'EU',
            name: fullName,
            normalizedName: normalizeName(fullName),
            type: String(subjectType).toLowerCase().includes('person') ? 'individual' : 'entity',
            programs: programmes,
            aliases,
            normalizedAliases: aliases.map(normalizeName),
            details: {
                euReferenceNumber: entity['@_euReferenceNumber'] || entity['@_logicalId'] || undefined,
                designationDate: entity['@_designationDate'] || undefined,
            },
        });
    }

    return { entries, lastUpdated: generationDate };
}

/** Parse UN Consolidated Sanctions XML */
function parseUnSanctions(xmlText) {
    const parsed = xmlParser.parse(xmlText);
    const root = parsed?.CONSOLIDATED_LIST;
    if (!root) throw new Error('Invalid UN sanctions XML structure');

    const dateGenerated = root['@_dateGenerated'] || 'Unknown';
    const entries = [];

    // Parse individuals
    const individuals = root?.INDIVIDUALS?.INDIVIDUAL || [];
    const indivArray = Array.isArray(individuals) ? individuals : [individuals];
    for (const ind of indivArray) {
        if (!ind) continue;
        const firstName = ind.FIRST_NAME || '';
        const secondName = ind.SECOND_NAME || '';
        const thirdName = ind.THIRD_NAME || '';
        const fourthName = ind.FOURTH_NAME || '';
        const fullName = [firstName, secondName, thirdName, fourthName].filter(Boolean).join(' ').trim();
        if (!fullName) continue;

        const aliases = [];
        if (ind.INDIVIDUAL_ALIAS) {
            const aliasList = Array.isArray(ind.INDIVIDUAL_ALIAS) ? ind.INDIVIDUAL_ALIAS : [ind.INDIVIDUAL_ALIAS];
            for (const a of aliasList) {
                const aliasName = a.ALIAS_NAME || '';
                if (aliasName) aliases.push(aliasName);
            }
        }

        const programs = [];
        if (ind.UN_LIST_TYPE) programs.push(ind.UN_LIST_TYPE);
        if (ind.REFERENCE_NUMBER) programs.push(ind.REFERENCE_NUMBER);

        entries.push({
            list: 'UN',
            name: fullName,
            normalizedName: normalizeName(fullName),
            type: 'individual',
            programs,
            aliases,
            normalizedAliases: aliases.map(normalizeName),
            details: {
                dataid: ind.DATAID || undefined,
                listedOn: ind.LISTED_ON || undefined,
                nationality: ind.NATIONALITY?.VALUE || undefined,
                dateOfBirth: ind.INDIVIDUAL_DATE_OF_BIRTH?.DATE || ind.INDIVIDUAL_DATE_OF_BIRTH?.YEAR || undefined,
                comments: ind.COMMENTS1 || undefined,
            },
        });
    }

    // Parse entities
    const entities = root?.ENTITIES?.ENTITY || [];
    const entityArray = Array.isArray(entities) ? entities : [entities];
    for (const ent of entityArray) {
        if (!ent) continue;
        const fullName = ent.FIRST_NAME || ent.NAME || '';
        if (!fullName) continue;

        const aliases = [];
        if (ent.ENTITY_ALIAS) {
            const aliasList = Array.isArray(ent.ENTITY_ALIAS) ? ent.ENTITY_ALIAS : [ent.ENTITY_ALIAS];
            for (const a of aliasList) {
                const aliasName = a.ALIAS_NAME || '';
                if (aliasName) aliases.push(aliasName);
            }
        }

        const programs = [];
        if (ent.UN_LIST_TYPE) programs.push(ent.UN_LIST_TYPE);
        if (ent.REFERENCE_NUMBER) programs.push(ent.REFERENCE_NUMBER);

        entries.push({
            list: 'UN',
            name: fullName,
            normalizedName: normalizeName(fullName),
            type: 'entity',
            programs,
            aliases,
            normalizedAliases: aliases.map(normalizeName),
            details: {
                dataid: ent.DATAID || undefined,
                listedOn: ent.LISTED_ON || undefined,
                comments: ent.COMMENTS1 || undefined,
            },
        });
    }

    return { entries, lastUpdated: dateGenerated };
}

/** Parse UK OFSI CSV (ConList.csv) */
function parseUkOfsi(csvText) {
    const lines = csvText.split('\n');
    if (lines.length < 2) throw new Error('Invalid UK OFSI CSV');

    // Parse header
    const headerLine = lines[0];
    const headers = parseCSVLine(headerLine);

    const nameIdx = headers.findIndex((h) => /name.?6/i.test(h) || /^Name$/i.test(h));
    const name1Idx = headers.findIndex((h) => /name.?1/i.test(h));
    const name2Idx = headers.findIndex((h) => /name.?2/i.test(h));
    const name3Idx = headers.findIndex((h) => /name.?3/i.test(h));
    const name4Idx = headers.findIndex((h) => /name.?4/i.test(h));
    const name5Idx = headers.findIndex((h) => /name.?5/i.test(h));
    const name6Idx = headers.findIndex((h) => /name.?6/i.test(h));
    const typeIdx = headers.findIndex((h) => /group.?type/i.test(h) || /^Type$/i.test(h));
    const regimeIdx = headers.findIndex((h) => /regime/i.test(h));
    const aliasIdx = headers.findIndex((h) => /alias/i.test(h));
    const dobIdx = headers.findIndex((h) => /dob/i.test(h) || /date.*birth/i.test(h));
    const lastUpdatedIdx = headers.findIndex((h) => /last.*updated/i.test(h) || /date.*listed/i.test(h));

    const entries = [];
    let latestDate = 'Unknown';

    for (let i = 1; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;

        const cols = parseCSVLine(line);

        // Build full name from name columns
        const nameParts = [];
        for (const idx of [name1Idx, name2Idx, name3Idx, name4Idx, name5Idx, name6Idx]) {
            if (idx >= 0 && cols[idx]) nameParts.push(cols[idx].trim());
        }
        // Fallback to nameIdx if name parts are empty
        if (nameParts.length === 0 && nameIdx >= 0 && cols[nameIdx]) {
            nameParts.push(cols[nameIdx].trim());
        }

        const fullName = nameParts.filter(Boolean).join(' ').trim();
        if (!fullName) continue;

        const entityType = (typeIdx >= 0 && cols[typeIdx]) ? cols[typeIdx].toLowerCase() : 'unknown';
        const regime = (regimeIdx >= 0 && cols[regimeIdx]) ? cols[regimeIdx] : '';
        const alias = (aliasIdx >= 0 && cols[aliasIdx]) ? cols[aliasIdx] : '';
        const dob = (dobIdx >= 0 && cols[dobIdx]) ? cols[dobIdx] : '';
        const updated = (lastUpdatedIdx >= 0 && cols[lastUpdatedIdx]) ? cols[lastUpdatedIdx] : '';

        if (updated && updated > latestDate) latestDate = updated;

        const aliases = alias ? alias.split(';').map((a) => a.trim()).filter(Boolean) : [];

        entries.push({
            list: 'UK_OFSI',
            name: fullName,
            normalizedName: normalizeName(fullName),
            type: entityType.includes('individual') ? 'individual' : 'entity',
            programs: regime ? [regime] : [],
            aliases,
            normalizedAliases: aliases.map(normalizeName),
            details: {
                dateOfBirth: dob || undefined,
                lastUpdated: updated || undefined,
            },
        });
    }

    return { entries, lastUpdated: latestDate };
}

/** Parse a CSV line handling quoted fields */
function parseCSVLine(line) {
    const result = [];
    let current = '';
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
            if (inQuotes && i + 1 < line.length && line[i + 1] === '"') {
                current += '"';
                i++;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (ch === ',' && !inQuotes) {
            result.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    result.push(current.trim());
    return result;
}

// ============================================================================
// LIST FETCHING
// ============================================================================

async function fetchList(listKey) {
    if (isCacheValid(listKey)) {
        log.info(`Using cached ${LIST_NAMES[listKey]} list (${cache[listKey].entries.length} entries)`);
        return;
    }

    const url = LIST_URLS[listKey];
    log.info(`Downloading ${LIST_NAMES[listKey]} list from ${url.substring(0, 60)}...`);

    try {
        const response = await fetch(url, {
            headers: {
                'Accept': listKey === 'uk' ? 'text/csv' : 'application/xml',
                'User-Agent': 'FullSanctionsScreener/1.0',
            },
            timeout: 60000,
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        const text = await response.text();
        log.info(`Downloaded ${LIST_NAMES[listKey]} (${(text.length / 1024).toFixed(0)} KB). Parsing...`);

        let result;
        switch (listKey) {
            case 'ofac':
                result = parseOfacSdn(text);
                break;
            case 'eu':
                result = parseEuSanctions(text);
                break;
            case 'un':
                result = parseUnSanctions(text);
                break;
            case 'uk':
                result = parseUkOfsi(text);
                break;
            default:
                throw new Error(`Unknown list: ${listKey}`);
        }

        cache[listKey] = {
            entries: result.entries,
            lastUpdated: result.lastUpdated,
            fetchedAt: Date.now(),
            recordCount: result.entries.length,
        };

        log.info(`Parsed ${LIST_NAMES[listKey]}: ${result.entries.length} entries (updated: ${result.lastUpdated})`);
    } catch (err) {
        log.error(`Failed to fetch ${LIST_NAMES[listKey]}: ${err.message}`);
        // Keep stale cache if available
        if (cache[listKey].entries.length > 0) {
            log.warning(`Using stale cache for ${LIST_NAMES[listKey]} (${cache[listKey].entries.length} entries)`);
        }
    }
}

async function fetchAllLists(requestedLists) {
    const promises = requestedLists.map((key) => fetchList(key));
    await Promise.allSettled(promises);
}

// ============================================================================
// SCREENING ENGINE
// ============================================================================

function screenEntityAgainstList(queryNorm, listKey, fuzzyMatch, threshold, maxResults) {
    const listEntries = cache[listKey].entries;
    const matches = [];

    for (const entry of listEntries) {
        // Check main name
        let bestScore = computeMatchScore(queryNorm, entry.normalizedName, fuzzyMatch);

        // Check aliases
        for (const aliasNorm of entry.normalizedAliases) {
            const aliasScore = computeMatchScore(queryNorm, aliasNorm, fuzzyMatch);
            if (aliasScore > bestScore) bestScore = aliasScore;
        }

        if (bestScore >= threshold) {
            matches.push({
                list: entry.list,
                name: entry.name,
                score: Math.round(bestScore * 100) / 100,
                type: entry.type,
                programs: entry.programs,
                aliases: entry.aliases,
                details: entry.details,
            });
        }
    }

    // Sort by score descending, take top N
    matches.sort((a, b) => b.score - a.score);
    return matches.slice(0, maxResults);
}

async function performScreening(queryName, requestedLists, fuzzyMatch, threshold, maxResults) {
    const startTime = Date.now();
    const queryNorm = normalizeName(queryName);

    if (!queryNorm) {
        return {
            query: queryName,
            totalMatches: 0,
            matches: [],
            listsChecked: [],
            screeningDate: new Date().toISOString(),
            processingTimeMs: Date.now() - startTime,
            error: 'Empty query name after normalization',
        };
    }

    // Ensure requested lists are fetched
    await fetchAllLists(requestedLists);

    const allMatches = [];
    const listsChecked = [];

    for (const listKey of requestedLists) {
        if (cache[listKey].entries.length === 0) continue;
        listsChecked.push(LIST_NAMES[listKey]);

        const matches = screenEntityAgainstList(queryNorm, listKey, fuzzyMatch, threshold, maxResults);
        allMatches.push(...matches);
    }

    // Sort all matches by score, de-duplicate by name+list
    allMatches.sort((a, b) => b.score - a.score);
    const seen = new Set();
    const dedupedMatches = [];
    for (const m of allMatches) {
        const key = `${m.list}:${m.name}`;
        if (!seen.has(key)) {
            seen.add(key);
            dedupedMatches.push(m);
        }
    }

    const finalMatches = dedupedMatches.slice(0, maxResults);

    return {
        query: queryName,
        totalMatches: finalMatches.length,
        matches: finalMatches,
        listsChecked,
        screeningDate: new Date().toISOString(),
        processingTimeMs: Date.now() - startTime,
    };
}

// ============================================================================
// CORS HEADERS
// ============================================================================

function setCorsHeaders(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Content-Type', 'application/json');
}

// ============================================================================
// REQUEST BODY PARSER
// ============================================================================

function parseRequestBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', (chunk) => {
            body += chunk;
            if (body.length > 1048576) { // 1MB limit
                reject(new Error('Request body too large'));
            }
        });
        req.on('end', () => {
            try {
                resolve(body ? JSON.parse(body) : {});
            } catch (err) {
                reject(new Error(`Invalid JSON: ${err.message}`));
            }
        });
        req.on('error', reject);
    });
}

// ============================================================================
// RESOLVE REQUESTED LISTS
// ============================================================================

function resolveListKeys(listsParam) {
    const allKeys = ['ofac', 'eu', 'un', 'uk'];

    if (!listsParam || listsParam === 'all') return allKeys;

    if (typeof listsParam === 'string') {
        return listsParam.split(',').map((s) => s.trim().toLowerCase()).filter((s) => allKeys.includes(s));
    }

    if (Array.isArray(listsParam)) {
        return listsParam.map((s) => String(s).trim().toLowerCase()).filter((s) => allKeys.includes(s));
    }

    return allKeys;
}

// ============================================================================
// MAIN ACTOR
// ============================================================================

await Actor.init();

const input = await Actor.getInput() || {};
const {
    queries = [],
    lists: inputLists = ['ofac', 'eu', 'un', 'uk'],
    fuzzyMatch: inputFuzzy = true,
    matchThreshold: inputThreshold = 0.7,
    maxResults: inputMaxResults = 10,
} = input;

log.info('Full Sanctions Screener starting...');
log.info('Pre-fetching all sanctions lists...');

const defaultLists = resolveListKeys(inputLists);
await fetchAllLists(defaultLists);

const totalEntries = Object.values(cache).reduce((sum, c) => sum + c.entries.length, 0);
log.info(`All lists loaded. Total entries across all lists: ${totalEntries}`);

// ---- BATCH MODE ----
if (queries && queries.length > 0) {
    log.info(`BATCH MODE: Screening ${queries.length} entities`);

    for (const queryName of queries) {
        if (!queryName || typeof queryName !== 'string' || queryName.trim() === '') continue;

        const result = await performScreening(queryName, defaultLists, inputFuzzy, inputThreshold, inputMaxResults);
        await Actor.pushData(result);

        log.info(`Screened "${queryName}": ${result.totalMatches} matches across ${result.listsChecked.join(', ')}`);

        try {
            await Actor.charge({ eventName: 'entity-screened', count: 1 });
        } catch (err) {
            log.warning(`PPE charge failed: ${err.message}`);
        }
    }

    log.info(`Batch screening complete. Processed ${queries.length} entities.`);
    await Actor.exit();
}

// ---- STANDBY MODE: HTTP Server ----
const port = process.env.ACTOR_WEB_SERVER_PORT || process.env.APIFY_ACTOR_WEB_SERVER_PORT || 4321;

const server = http.createServer(async (req, res) => {
    try {
        setCorsHeaders(res);

        // CORS preflight
        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            return res.end();
        }

        // Readiness probe
        if (req.headers['x-apify-container-server-readiness-probe']) {
            res.writeHead(200);
            return res.end(JSON.stringify({ ready: true }));
        }

        const url = new URL(req.url, `http://localhost:${port}`);
        const path = url.pathname;

        // ---- GET /health ----
        if (path === '/health' || path === '/') {
            const listStatus = {};
            for (const [key, name] of Object.entries(LIST_NAMES)) {
                listStatus[name] = {
                    entries: cache[key].entries.length,
                    lastUpdated: cache[key].lastUpdated,
                    cacheAge: cache[key].fetchedAt > 0
                        ? `${Math.round((Date.now() - cache[key].fetchedAt) / 60000)}m ago`
                        : 'not loaded',
                };
            }

            res.writeHead(200);
            return res.end(JSON.stringify({
                name: 'Full Sanctions Screener API',
                version: '1.0.0',
                status: 'healthy',
                totalEntries,
                lists: listStatus,
                endpoints: [
                    'GET  /screen?name=ENTITY_NAME&lists=all&fuzzyMatch=true&threshold=0.7',
                    'POST /screen { "name": "...", "lists": ["ofac","eu","un","uk"], "fuzzyMatch": true }',
                    'GET  /lists',
                    'GET  /health',
                ],
                pricing: '$0.015 per entity screened',
            }));
        }

        // ---- GET /lists ----
        if (path === '/lists') {
            const listsInfo = {};
            for (const [key, name] of Object.entries(LIST_NAMES)) {
                listsInfo[name] = {
                    key,
                    entries: cache[key].recordCount,
                    lastUpdated: cache[key].lastUpdated,
                    source: LIST_URLS[key],
                    cached: isCacheValid(key),
                    cachedAt: cache[key].fetchedAt > 0 ? new Date(cache[key].fetchedAt).toISOString() : null,
                };
            }

            res.writeHead(200);
            return res.end(JSON.stringify({
                availableLists: listsInfo,
                totalEntries,
                cachePolicy: '24-hour TTL, auto-refresh on first request after expiry',
            }));
        }

        // ---- GET /screen ----
        if (path === '/screen' && req.method === 'GET') {
            const name = url.searchParams.get('name') || url.searchParams.get('entity') || url.searchParams.get('query');
            if (!name) {
                res.writeHead(400);
                return res.end(JSON.stringify({
                    error: 'Missing required parameter: name',
                    usage: '/screen?name=ENTITY_NAME&lists=all&fuzzyMatch=true&threshold=0.7',
                }));
            }

            const listsParam = url.searchParams.get('lists') || 'all';
            const requestedLists = resolveListKeys(listsParam);
            const fuzzy = url.searchParams.get('fuzzyMatch') !== 'false';
            const threshold = parseFloat(url.searchParams.get('threshold') || '0.7');
            const maxRes = parseInt(url.searchParams.get('maxResults') || '10', 10);

            const result = await performScreening(name, requestedLists, fuzzy, threshold, maxRes);

            try {
                await Actor.charge({ eventName: 'entity-screened', count: 1 });
            } catch (err) {
                log.warning(`PPE charge failed: ${err.message}`);
            }

            res.writeHead(200);
            return res.end(JSON.stringify(result));
        }

        // ---- POST /screen ----
        if (path === '/screen' && req.method === 'POST') {
            let body;
            try {
                body = await parseRequestBody(req);
            } catch (err) {
                res.writeHead(400);
                return res.end(JSON.stringify({ error: err.message }));
            }

            const name = body.name || body.entity || body.query;
            if (!name) {
                res.writeHead(400);
                return res.end(JSON.stringify({
                    error: 'Missing required field: name',
                    usage: '{ "name": "ENTITY_NAME", "lists": ["ofac","eu","un","uk"], "fuzzyMatch": true }',
                }));
            }

            const requestedLists = resolveListKeys(body.lists || 'all');
            const fuzzy = body.fuzzyMatch !== false;
            const threshold = typeof body.threshold === 'number' ? body.threshold : (body.matchThreshold || 0.7);
            const maxRes = body.maxResults || 10;

            const result = await performScreening(name, requestedLists, fuzzy, threshold, maxRes);

            try {
                await Actor.charge({ eventName: 'entity-screened', count: 1 });
            } catch (err) {
                log.warning(`PPE charge failed: ${err.message}`);
            }

            res.writeHead(200);
            return res.end(JSON.stringify(result));
        }

        // ---- 404 ----
        res.writeHead(404);
        res.end(JSON.stringify({
            error: 'Not found',
            availableEndpoints: ['/screen', '/lists', '/health'],
        }));
    } catch (err) {
        log.error(`Request error: ${err.message}`);
        if (!res.headersSent) {
            res.writeHead(500);
            res.end(JSON.stringify({ error: 'Internal server error', message: err.message }));
        }
    }
});

server.listen(port, () => {
    log.info(`Full Sanctions Screener API running on port ${port}`);
    log.info(`Loaded: ${Object.entries(cache).map(([k, v]) => `${LIST_NAMES[k]}=${v.entries.length}`).join(', ')}`);
    log.info('Endpoints: GET/POST /screen, GET /lists, GET /health');
});

log.info('Full Sanctions Screener ready in standby mode.');

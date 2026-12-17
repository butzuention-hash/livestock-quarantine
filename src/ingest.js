// 공공데이터 CSV(UTF-8/EUC-KR 자동 디코딩) 및 농림축산식품부(data.mafra.go.kr) OpenAPI 수집기

import { normalizeSido, normalizeSigun } from './regions.js';

export function decodeTextAuto(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  // UTF-8 BOM 제거
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(bytes.subarray(3)), encoding: 'UTF-8-BOM' };
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text, encoding: 'UTF-8' };
  } catch {
    try {
      const text = new TextDecoder('euc-kr').decode(bytes);
      return { text, encoding: 'EUC-KR' };
    } catch {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      return { text, encoding: 'UTF-8-FALLBACK' };
    }
  }
}

function parseCsvRows(csvText) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    const next = csvText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(cell.trim());
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
      cell = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      row.push(cell.trim());
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some((v) => v !== '')) rows.push(row);
  }
  return rows;
}

function toInt(val) {
  if (val === null || val === undefined || val === '') return 0;
  const cleaned = String(val).replace(/,/g, '').replace(/[^\d.-]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
}

function pickField(obj, candidates) {
  const entries = Object.entries(obj);
  for (const cand of candidates) {
    if (obj[cand] !== undefined && obj[cand] !== '') return obj[cand];
    const lowerCand = cand.toLowerCase();
    for (const [k, v] of entries) {
      if (k.toLowerCase() === lowerCand && v !== undefined && v !== '') return v;
    }
  }
  // 부분 일치 보조 검색
  for (const cand of candidates) {
    const lowerCand = cand.toLowerCase();
    for (const [k, v] of entries) {
      if (k.toLowerCase().includes(lowerCand) && v !== undefined && v !== '') return v;
    }
  }
  return undefined;
}

export function normalizeCattleRecord(rawObj, mode = 'both') {
  const rawSido = pickField(rawObj, ['시도명', '시도', 'CTPV_NM', 'SIDO_NM', 'SIDO', '도명', 'AREA_NM']);
  const rawSigun = pickField(rawObj, ['시군구명', '시군명', '시군', 'SGG_NM', 'SIGUN_NM', 'SIGUNGU_NM', 'SIGUN', 'SIGNGU_NM']);

  if (!rawSido || !rawSigun) return null;
  const sido = normalizeSido(rawSido);
  const sigun = normalizeSigun(rawSigun);
  if (!sido || !sigun || sigun === '소계' || sigun === '합계' || sido === '합계') return null;

  const baseYmRaw = pickField(rawObj, ['기준년월', '기준일자', 'BASE_YM', 'STDR_YM', 'CRTR_YM', 'STD_YM', 'BASE_DE']) || '2025-12';
  const baseYm = String(baseYmRaw).trim().slice(0, 7);

  const speciesRaw = String(pickField(rawObj, ['축종명', '축종', '가축종류', 'LVSTCK_KND', 'SPCS_NM', 'KND_NM']) || '').trim();

  const hwFarmsExplicit = pickField(rawObj, ['한우농가수', '한우_농가수', '한우 농가수', 'HNW_FHS_CNT', 'HANWOO_FARMS', '한우농가']);
  const hwHeadExplicit = pickField(rawObj, ['한우두수', '한우_두수', '한우 두수', '한우사육두수', 'HNW_HEAD_CNT', 'HANWOO_HEAD', '한우마릿수']);
  const bfFarmsExplicit = pickField(rawObj, ['육우농가수', '육우_농가수', '육우 농가수', 'BEEF_FHS_CNT', 'BEEF_FARMS', '육우농가']);
  const bfHeadExplicit = pickField(rawObj, ['육우두수', '육우_두수', '육우 두수', '육우사육두수', 'BEEF_HEAD_CNT', 'BEEF_HEAD', '육우마릿수']);

  const genericFarms = pickField(rawObj, ['농가수', '사육농가수', 'FHS_CNT', 'FARM_CNT', 'BRDG_FHS_CNT', 'TOT_FHS_CNT']);
  const genericHead = pickField(rawObj, ['사육두수', '두수', '마릿수', 'BRD_HEAD_CNT', 'HEAD_CNT', 'BRDG_HEAD_CNT', 'TOT_HEAD_CNT']);

  let hanwooFarms = hwFarmsExplicit !== undefined ? toInt(hwFarmsExplicit) : null;
  let hanwooHead = hwHeadExplicit !== undefined ? toInt(hwHeadExplicit) : null;
  let beefFarms = bfFarmsExplicit !== undefined ? toInt(bfFarmsExplicit) : null;
  let beefHead = bfHeadExplicit !== undefined ? toInt(bfHeadExplicit) : null;

  // 단일 축종 전용 컬럼이 없을 경우 축종명 또는 mode 기준으로 매핑
  if (hanwooFarms === null && beefFarms === null && (genericFarms !== undefined || genericHead !== undefined)) {
    const fVal = toInt(genericFarms);
    const hVal = toInt(genericHead);
    if (speciesRaw.includes('육우') || (speciesRaw === '' && mode === 'beef')) {
      beefFarms = fVal;
      beefHead = hVal;
    } else {
      hanwooFarms = fVal;
      hanwooHead = hVal;
    }
  } else if (mode === 'hanwoo') {
    if (hanwooFarms === null && genericFarms !== undefined) hanwooFarms = toInt(genericFarms);
    if (hanwooHead === null && genericHead !== undefined) hanwooHead = toInt(genericHead);
  } else if (mode === 'beef') {
    if (beefFarms === null && genericFarms !== undefined) beefFarms = toInt(genericFarms);
    if (beefHead === null && genericHead !== undefined) beefHead = toInt(genericHead);
  }

  return {
    sido,
    sigun,
    hanwoo_farms: hanwooFarms,
    hanwoo_head: hanwooHead,
    beef_farms: beefFarms,
    beef_head: beefHead,
    base_ym: baseYm,
  };
}

export async function upsertCattleRecords(db, records, sourceTag = 'CSV', mode = 'both') {
  // 동일 시군 합산 병합 (예: 축종별 다중 행이 들어온 경우)
  const mergedMap = new Map();

  for (const rec of records) {
    const key = `${rec.sido}|${rec.sigun}`;
    const existing = mergedMap.get(key) || {
      sido: rec.sido,
      sigun: rec.sigun,
      hanwoo_farms: null,
      hanwoo_head: null,
      beef_farms: null,
      beef_head: null,
      base_ym: rec.base_ym || '2025-12',
    };

    if (rec.hanwoo_farms !== null) existing.hanwoo_farms = (existing.hanwoo_farms ?? 0) + rec.hanwoo_farms;
    if (rec.hanwoo_head !== null) existing.hanwoo_head = (existing.hanwoo_head ?? 0) + rec.hanwoo_head;
    if (rec.beef_farms !== null) existing.beef_farms = (existing.beef_farms ?? 0) + rec.beef_farms;
    if (rec.beef_head !== null) existing.beef_head = (existing.beef_head ?? 0) + rec.beef_head;
    if (rec.base_ym) existing.base_ym = rec.base_ym;

    mergedMap.set(key, existing);
  }

  const items = Array.from(mergedMap.values());
  if (items.length === 0) return 0;

  // 기존 DB 레코드 조회 (부분 축종 업데이트 시 상대 축종 값 보존)
  const existingRows = await db.prepare('SELECT sido, sigun, hanwoo_farms, hanwoo_head, beef_farms, beef_head FROM cattle_stats').all();
  const dbMap = new Map();
  for (const row of existingRows.results || []) {
    dbMap.set(`${row.sido}|${row.sigun}`, row);
  }

  const stmts = items.map((item) => {
    const prev = dbMap.get(`${item.sido}|${item.sigun}`);
    const hwFarms = item.hanwoo_farms !== null ? item.hanwoo_farms : (mode === 'beef' && prev ? prev.hanwoo_farms : 0);
    const hwHead = item.hanwoo_head !== null ? item.hanwoo_head : (mode === 'beef' && prev ? prev.hanwoo_head : 0);
    const bfFarms = item.beef_farms !== null ? item.beef_farms : (mode === 'hanwoo' && prev ? prev.beef_farms : 0);
    const bfHead = item.beef_head !== null ? item.beef_head : (mode === 'hanwoo' && prev ? prev.beef_head : 0);

    const totalFarms = hwFarms + bfFarms;
    const totalHead = hwHead + bfHead;

    return db
      .prepare(
        `INSERT INTO cattle_stats (
          sido, sigun, hanwoo_farms, hanwoo_head, beef_farms, beef_head, total_farms, total_head, base_ym, source, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(sido, sigun) DO UPDATE SET
          hanwoo_farms = excluded.hanwoo_farms,
          hanwoo_head = excluded.hanwoo_head,
          beef_farms = excluded.beef_farms,
          beef_head = excluded.beef_head,
          total_farms = excluded.total_farms,
          total_head = excluded.total_head,
          base_ym = excluded.base_ym,
          source = excluded.source,
          updated_at = excluded.updated_at`
      )
      .bind(
        item.sido,
        item.sigun,
        hwFarms,
        hwHead,
        bfFarms,
        bfHead,
        totalFarms,
        totalHead,
        item.base_ym,
        sourceTag
      );
  });

  const CHUNK = 50;
  for (let i = 0; i < stmts.length; i += CHUNK) {
    await db.batch(stmts.slice(i, i + CHUNK));
  }

  return items.length;
}

export async function processCsvUpload(db, buffer, filename = 'upload.csv', mode = 'both') {
  const { text, encoding } = decodeTextAuto(buffer);
  const rows = parseCsvRows(text);

  if (rows.length < 2) {
    throw new Error('CSV 파일에 헤더와 데이터 행이 최소 2줄 이상 필요합니다.');
  }

  const headers = rows[0].map((h) => h.replace(/^\uFEFF/, '').trim());
  const normalized = [];

  for (let i = 1; i < rows.length; i++) {
    const vals = rows[i];
    const obj = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = vals[c] ?? '';
    }
    const rec = normalizeCattleRecord(obj, mode);
    if (rec) normalized.push(rec);
  }

  const rawRows = rows.length - 1;
  if (normalized.length === 0) {
    throw new Error('유효한 시도/시군 및 사육두수 컬럼을 인식하지 못했습니다. (컬럼명 예: 시도, 시군, 한우농가수, 한우두수)');
  }

  const affected = await upsertCattleRecords(db, normalized, `CSV:${filename}`, mode);

  await db
    .prepare(
      `INSERT INTO ingestion_logs (ingest_type, source_detail, raw_rows, affected_regions, status, message, created_at)
       VALUES ('CSV', ?, ?, ?, 'SUCCESS', ?, datetime('now'))`
    )
    .bind(
      `${filename} (${encoding})`,
      rawRows,
      affected,
      `${encoding} 자동 디코딩 후 ${affected}개 시군 데이터 반영 완료`
    )
    .run();

  return { encoding, rawRows, affected };
}

export async function processMafraIngest(db, { apiKey, gridId, mode = 'both' }) {
  if (!apiKey || !gridId) {
    throw new Error('MAFRA API Key와 Grid ID를 모두 입력해주세요.');
  }

  const pageSize = 1000;
  let start = 1;
  let totalCnt = Infinity;
  const allRows = [];
  let pagesFetched = 0;

  while (start <= totalCnt && pagesFetched < 20) {
    const end = start + pageSize - 1;
    const url = `http://211.237.50.150/openapi/${encodeURIComponent(apiKey.trim())}/json/${encodeURIComponent(gridId.trim())}/${start}/${end}`;

    const res = await fetch(url, {
      headers: { 'User-Agent': 'AegisFarm-KR/1.0' },
    });

    if (!res.ok) {
      throw new Error(`MAFRA OpenAPI HTTP 오류 (${res.status})`);
    }

    const json = await res.json();
    const gridData = json[gridId.trim()] || Object.values(json)[0];

    if (!gridData) {
      throw new Error('MAFRA OpenAPI 응답 포맷을 해석할 수 없습니다.');
    }

    if (gridData.result && gridData.result.code && gridData.result.code !== 'INFO-000') {
      throw new Error(`MAFRA API 오류 [${gridData.result.code}]: ${gridData.result.message || '요청 실패'}`);
    }

    if (typeof gridData.totalCnt === 'number') {
      totalCnt = gridData.totalCnt;
    }

    const rows = Array.isArray(gridData.row) ? gridData.row : [];
    if (rows.length === 0) break;

    allRows.push(...rows);
    pagesFetched++;

    if (rows.length < pageSize) break;
    start += pageSize;
  }

  const normalized = [];
  for (const row of allRows) {
    const rec = normalizeCattleRecord(row, mode);
    if (rec) normalized.push(rec);
  }

  if (normalized.length === 0) {
    throw new Error(`수신된 ${allRows.length}행에서 유효한 시군 데이터를 매핑하지 못했습니다.`);
  }

  const affected = await upsertCattleRecords(db, normalized, `MAFRA:${gridId}`, mode);

  await db
    .prepare(
      `INSERT INTO ingestion_logs (ingest_type, source_detail, raw_rows, affected_regions, status, message, created_at)
       VALUES ('MAFRA', ?, ?, ?, 'SUCCESS', ?, datetime('now'))`
    )
    .bind(
      `${gridId} (모드: ${mode})`,
      allRows.length,
      affected,
      `${pagesFetched}페이지 자동 페이징 수집 후 ${affected}개 시군 DB 적재 완료`
    )
    .run();

  return {
    rawRows: allRows.length,
    pagesFetched,
    affected,
    mode,
  };
}

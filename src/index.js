// AegisFarm KR — Cloudflare Workers Backend API

import { getRegionCoords, haversineKm, normalizeSido, normalizeSigun, SEED_REGIONS } from './regions.js';
import { fetchWeatherAnalysis, collectHubWeatherSnapshots } from './weather.js';
import { processCsvUpload, processMafraIngest } from './ingest.js';
import { getAdminPassword, issueAdminToken, verifyAdminToken } from './auth.js';

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function errorResponse(message, status = 400) {
  return jsonResponse({ ok: false, error: message }, status);
}

function parseRssItems(xmlText) {
  const items = [];
  const itemMatches = xmlText.match(/<item>([\s\S]*?)<\/item>/g) || [];
  const decodeXml = (str = '') =>
    str
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .trim();

  for (const block of itemMatches.slice(0, 6)) {
    const title = decodeXml((block.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '');
    const link = decodeXml((block.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '');
    const pubDate = decodeXml((block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '');
    const source = decodeXml((block.match(/<source[^>]*>([\s\S]*?)<\/source>/) || [])[1] || 'Google News');

    if (title && link) {
      items.push({ title, link, pubDate, source });
    }
  }
  return items;
}

function enrichRegionRow(row) {
  const coords = getRegionCoords(row.sido, row.sigun);
  return {
    ...row,
    lat: coords.lat,
    lng: coords.lng,
  };
}

async function handleGetRegions(url, env) {
  const sidoFilter = url.searchParams.get('sido')?.trim() || '';
  const query = url.searchParams.get('q')?.trim() || '';

  const allRes = await env.DB.prepare(
    `SELECT id, sido, sigun, hanwoo_farms, hanwoo_head, beef_farms, beef_head, total_farms, total_head, base_ym, source, updated_at
     FROM cattle_stats
     ORDER BY total_head DESC`
  ).all();

  const allRows = (allRes.results || []).map(enrichRegionRow);
  const sidos = Array.from(new Set(allRows.map((r) => r.sido)));

  const filtered = allRows.filter((r) => {
    if (sidoFilter && sidoFilter !== '전체' && r.sido !== sidoFilter) return false;
    if (query) {
      const q = query.toLowerCase();
      return r.sido.toLowerCase().includes(q) || r.sigun.toLowerCase().includes(q);
    }
    return true;
  });

  const summary = filtered.reduce(
    (acc, r) => {
      acc.totalRegions += 1;
      acc.hanwooFarms += r.hanwoo_farms;
      acc.hanwooHead += r.hanwoo_head;
      acc.beefFarms += r.beef_farms;
      acc.beefHead += r.beef_head;
      acc.totalFarms += r.total_farms;
      acc.totalHead += r.total_head;
      return acc;
    },
    {
      totalRegions: 0,
      hanwooFarms: 0,
      hanwooHead: 0,
      beefFarms: 0,
      beefHead: 0,
      totalFarms: 0,
      totalHead: 0,
    }
  );

  return jsonResponse({
    ok: true,
    sidos,
    summary,
    regions: filtered,
    allRegionsCount: allRows.length,
  });
}

async function handleCalculate(request, env) {
  const body = await request.json().catch(() => null);
  if (!body) return errorResponse('요청 본문이 올바른 JSON 형식이 아닙니다.', 400);

  const diseaseType = body.diseaseType === 'LSD' ? 'LSD' : 'FMD';
  const outbreakFarms = Math.max(1, Math.min(500, Number(body.outbreakFarms) || 1));
  const cullingMode = body.cullingMode || 'affected'; // 'affected' (발생농가 살처분) | 'radius500' (500m 예방적 살처분 포함)
  const vialSize = Math.max(10, Math.min(100, Number(body.vialSize) || 50)); // 바이알당 도즈(기본 50두분)
  const spareRate = Math.max(0, Math.min(30, Number(body.spareRate ?? 10))); // 예비율(%)

  const requestedTargets = Array.isArray(body.targets) ? body.targets : [];
  if (requestedTargets.length === 0) {
    return errorResponse('최소 1개 이상의 시군을 선택해주세요.', 400);
  }

  const allRes = await env.DB.prepare(
    `SELECT id, sido, sigun, hanwoo_farms, hanwoo_head, beef_farms, beef_head, total_farms, total_head, base_ym
     FROM cattle_stats`
  ).all();
  const allRegions = (allRes.results || []).map(enrichRegionRow);

  const targetKeys = new Set(
    requestedTargets.map((t) => `${normalizeSido(t.sido)}|${normalizeSigun(t.sigun)}`)
  );

  const targetRegions = allRegions.filter((r) => targetKeys.has(`${r.sido}|${r.sigun}`));
  if (targetRegions.length === 0) {
    return errorResponse('선택한 시군 데이터를 데이터베이스에서 찾을 수 없습니다.', 404);
  }

  // 대상 시군 집계
  const targetStats = targetRegions.reduce(
    (acc, r) => {
      acc.farms += r.total_farms;
      acc.head += r.total_head;
      acc.hanwooHead += r.hanwoo_head;
      acc.beefHead += r.beef_head;
      return acc;
    },
    { farms: 0, head: 0, hanwooHead: 0, beefHead: 0 }
  );

  // 살처분 두수 산출 (농가당 평균 사육두수 × 발생농가수 × 질병/정책 계수)
  const avgHeadPerFarm = targetStats.farms > 0 ? targetStats.head / targetStats.farms : 55;
  const effectiveOutbreakFarms = Math.min(outbreakFarms, Math.max(1, targetStats.farms));
  const preventiveMultiplier =
    cullingMode === 'radius500'
      ? diseaseType === 'FMD'
        ? 2.4
        : 1.5
      : diseaseType === 'FMD'
        ? 1.0
        : 0.65; // LSD는 양성 개체 선별·부분 살처분 비중 반영

  const cullHead = Math.min(
    targetStats.head,
    Math.max(1, Math.round(effectiveOutbreakFarms * avgHeadPerFarm * preventiveMultiplier))
  );

  // 반경 40km 인접 시군 자동 탐지 (Haversine)
  const adjacentMap = new Map();
  const connectionLines = [];

  for (const target of targetRegions) {
    for (const candidate of allRegions) {
      const cKey = `${candidate.sido}|${candidate.sigun}`;
      if (targetKeys.has(cKey)) continue;

      const distKm = haversineKm(target.lat, target.lng, candidate.lat, candidate.lng);
      if (distKm <= 40) {
        const prev = adjacentMap.get(cKey);
        if (!prev || distKm < prev.distanceKm) {
          adjacentMap.set(cKey, {
            ...candidate,
            distanceKm: Math.round(distKm * 10) / 10,
            nearestTarget: `${target.sido} ${target.sigun}`,
          });
        }
        connectionLines.push({
          from: { sido: target.sido, sigun: target.sigun, lat: target.lat, lng: target.lng },
          to: { sido: candidate.sido, sigun: candidate.sigun, lat: candidate.lat, lng: candidate.lng },
          distanceKm: Math.round(distKm * 10) / 10,
        });
      }
    }
  }

  const adjacentRegions = Array.from(adjacentMap.values()).sort((a, b) => a.distanceKm - b.distanceKm);
  const adjacentHead = adjacentRegions.reduce((sum, r) => sum + r.total_head, 0);
  const adjacentFarms = adjacentRegions.reduce((sum, r) => sum + r.total_farms, 0);

  // 백신 도즈 및 바이알 수 산출: (대상 시군 잔여 두수 + 40km 인접 시군 두수) × (1 + 예비율)
  const targetRemainingHead = Math.max(0, targetStats.head - cullHead);
  const vaccineTargetHead = targetRemainingHead + adjacentHead;
  const vaccineDoses = Math.ceil(vaccineTargetHead * (1 + spareRate / 100));
  const vialCount = Math.ceil(vaccineDoses / vialSize);

  // 방역 인력 · 소독약 · 추정예산 산출
  const totalAffectedFarms = targetStats.farms + adjacentFarms;
  const checkpoints = Math.max(4, targetRegions.length * 4 + adjacentRegions.length * 2);
  const quarantinePersonnel = Math.round(
    effectiveOutbreakFarms * 14 + checkpoints * 6 + Math.ceil(vaccineDoses / 1800)
  );
  const disinfectantLiters = Math.round(
    effectiveOutbreakFarms * 350 + totalAffectedFarms * 8 + checkpoints * 220
  );

  // 추정 예산(원): 살처분 보상금(두당 평균 480만원) + 매몰/처리비(두당 45만원) + 백신/접종비(도즈당 FMD 3,200원 / LSD 4,500원) + 소독·인력 운영비
  const compensationCost = cullHead * 4800000;
  const disposalCost = cullHead * 450000;
  const vaccineUnitCost = diseaseType === 'FMD' ? 3200 : 4500;
  const vaccinationCost = vaccineDoses * vaccineUnitCost;
  const operationCost = quarantinePersonnel * 180000 * 7 + disinfectantLiters * 14000;
  const estimatedBudgetKrw = compensationCost + disposalCost + vaccinationCost + operationCost;

  // 대표 좌표(선택 시군 중심) 기준 Open-Meteo 실시간 기상 · 7일 예보 · 대기질(PM10/PM2.5) 분석
  const centroidLat = targetRegions.reduce((s, r) => s + r.lat, 0) / targetRegions.length;
  const centroidLng = targetRegions.reduce((s, r) => s + r.lng, 0) / targetRegions.length;
  const weather = await fetchWeatherAnalysis(centroidLat, centroidLng, diseaseType);

  const targetSummaryText = targetRegions.map((r) => `${r.sido} ${r.sigun}`).join(', ');

  // 시뮬레이션 로그 D1 저장
  await env.DB.prepare(
    `INSERT INTO simulation_logs (
      disease_type, target_sigun, outbreak_farms, cull_head, vaccine_doses, vial_count, adjacent_count, estimated_budget_krw, risk_level, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
  )
    .bind(
      diseaseType,
      targetSummaryText,
      effectiveOutbreakFarms,
      cullHead,
      vaccineDoses,
      vialCount,
      adjacentRegions.length,
      estimatedBudgetKrw,
      weather.risk.level
    )
    .run();

  return jsonResponse({
    ok: true,
    diseaseType,
    diseaseName: diseaseType === 'FMD' ? '구제역 (FMD)' : '럼피스킨병 (LSD)',
    cullingMode,
    targets: targetRegions,
    summary: {
      targetRegionsCount: targetRegions.length,
      targetFarms: targetStats.farms,
      targetHead: targetStats.head,
      outbreakFarms: effectiveOutbreakFarms,
      cullHead,
      targetRemainingHead,
      adjacentRegionsCount: adjacentRegions.length,
      adjacentHead,
      vaccineTargetHead,
      vaccineDoses,
      vialCount,
      vialSize,
      spareRate,
    },
    resources: {
      quarantinePersonnel,
      checkpoints,
      disinfectantLiters,
      estimatedBudgetKrw,
      breakdown: {
        compensationCost,
        disposalCost,
        vaccinationCost,
        operationCost,
      },
    },
    adjacentRegions,
    connectionLines,
    weather,
  });
}

async function handleNews() {
  const rssUrl =
    'https://news.google.com/rss/search?q=%EA%B5%AC%EC%A0%9C%EC%97%AD+OR+%EB%9F%BC%ED%94%BC%EC%8A%A4%ED%82%A8%EB%B3%91&hl=ko&gl=KR&ceid=KR:ko';
  try {
    const res = await fetch(rssUrl, {
      headers: { 'User-Agent': 'AegisFarm-KR/1.0' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xml = await res.text();
    const items = parseRssItems(xml);
    return jsonResponse({ ok: true, items, live: true });
  } catch {
    return jsonResponse({
      ok: true,
      live: false,
      items: [
        {
          title: '농식품부, 가축전염병 특별방역대책기간 전국 소 일제 백신접종 점검',
          link: 'https://www.mafra.go.kr',
          pubDate: new Date().toUTCString(),
          source: '농림축산식품부 안내',
        },
        {
          title: '가축위생방역지원본부, 구제역·럼피스킨병 차단방역 예찰 및 시료채취 강화',
          link: 'https://www.lhca.or.kr',
          pubDate: new Date().toUTCString(),
          source: '가축위생방역지원본부',
        },
      ],
    });
  }
}

async function handleIngestCsv(request, env) {
  const contentType = request.headers.get('Content-Type') || '';
  let buffer;
  let filename = 'upload.csv';
  let mode = 'both';

  if (contentType.includes('multipart/form-data')) {
    const form = await request.formData();
    const file = form.get('file');
    mode = String(form.get('mode') || 'both');
    if (!file || typeof file === 'string') {
      return errorResponse('CSV 파일을 첨부해주세요.', 400);
    }
    filename = file.name || 'upload.csv';
    buffer = await file.arrayBuffer();
  } else {
    buffer = await request.arrayBuffer();
  }

  try {
    const result = await processCsvUpload(env.DB, buffer, filename, mode);
    return jsonResponse({ ok: true, ...result });
  } catch (err) {
    await env.DB.prepare(
      `INSERT INTO ingestion_logs (ingest_type, source_detail, raw_rows, affected_regions, status, message, created_at)
       VALUES ('CSV', ?, 0, 0, 'FAILED', ?, datetime('now'))`
    )
      .bind(filename, err.message)
      .run()
      .catch(() => {});
    return errorResponse(err.message, 400);
  }
}

async function handleIngestMafra(request, env) {
  const body = await request.json().catch(() => ({}));
  const apiKey = (body.apiKey || env.MAFRA_API_KEY || '').trim();
  const gridId = (body.gridId || '').trim();
  const mode = body.mode || 'both';

  try {
    const result = await processMafraIngest(env.DB, { apiKey, gridId, mode });
    return jsonResponse({ ok: true, ...result });
  } catch (err) {
    await env.DB.prepare(
      `INSERT INTO ingestion_logs (ingest_type, source_detail, raw_rows, affected_regions, status, message, created_at)
       VALUES ('MAFRA', ?, 0, 0, 'FAILED', ?, datetime('now'))`
    )
      .bind(gridId || 'UNKNOWN_GRID', err.message)
      .run()
      .catch(() => {});
    return errorResponse(err.message, 400);
  }
}

async function handleAdminLogin(request, env) {
  const body = await request.json().catch(() => ({}));
  const password = String(body.password || '');
  if (!password || password !== getAdminPassword(env)) {
    return errorResponse('관리자 비밀번호가 올바르지 않습니다.', 401);
  }
  const { token, expiresAt } = await issueAdminToken(env);
  return jsonResponse({ ok: true, token, expiresAt });
}

async function handleAdminOverview(env) {
  const [cattleRes, simRes, ingestRes] = await Promise.all([
    env.DB.prepare(
      `SELECT id, sido, sigun, hanwoo_farms, hanwoo_head, beef_farms, beef_head, total_farms, total_head, base_ym, source, updated_at
       FROM cattle_stats
       ORDER BY total_head DESC`
    ).all(),
    env.DB.prepare(
      `SELECT id, disease_type, target_sigun, outbreak_farms, cull_head, vaccine_doses, vial_count, adjacent_count, estimated_budget_krw, risk_level, created_at
       FROM simulation_logs
       ORDER BY id DESC
       LIMIT 50`
    ).all(),
    env.DB.prepare(
      `SELECT id, ingest_type, source_detail, raw_rows, affected_regions, status, message, created_at
       FROM ingestion_logs
       ORDER BY id DESC
       LIMIT 50`
    ).all(),
  ]);

  const cattleStats = cattleRes.results || [];
  const totalHead = cattleStats.reduce((s, r) => s + r.total_head, 0);
  const totalFarms = cattleStats.reduce((s, r) => s + r.total_farms, 0);

  return jsonResponse({
    ok: true,
    stats: {
      regionsCount: cattleStats.length,
      totalFarms,
      totalHead,
      simulationsCount: (simRes.results || []).length,
      ingestionsCount: (ingestRes.results || []).length,
    },
    cattleStats,
    simulationLogs: simRes.results || [],
    ingestionLogs: ingestRes.results || [],
  });
}

async function handleAdminReseed(env) {
  await env.DB.prepare('DELETE FROM cattle_stats').run();

  const stmts = SEED_REGIONS.map((r) => {
    const totalFarms = r.hanwoo_farms + r.beef_farms;
    const totalHead = r.hanwoo_head + r.beef_head;
    return env.DB.prepare(
      `INSERT INTO cattle_stats (
        sido, sigun, hanwoo_farms, hanwoo_head, beef_farms, beef_head, total_farms, total_head, base_ym, source, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2025-12', 'SEED', datetime('now'))`
    ).bind(r.sido, r.sigun, r.hanwoo_farms, r.hanwoo_head, r.beef_farms, r.beef_head, totalFarms, totalHead);
  });

  await env.DB.batch(stmts);

  await env.DB.prepare(
    `INSERT INTO ingestion_logs (ingest_type, source_detail, raw_rows, affected_regions, status, message, created_at)
     VALUES ('SEED', 'Admin Reseed (전국 42개 주요 거점)', 42, 42, 'SUCCESS', '관리자 요청으로 초기 42개 시군 데이터 재적재 완료', datetime('now'))`
  ).run();

  return jsonResponse({ ok: true, affected: SEED_REGIONS.length });
}

async function handleAdminCollectWeather(env) {
  const snapshots = await collectHubWeatherSnapshots();
  const okCount = snapshots.filter((s) => s.ok).length;

  await env.DB.prepare(
    `INSERT INTO ingestion_logs (ingest_type, source_detail, raw_rows, affected_regions, status, message, created_at)
     VALUES ('WEATHER', 'Open-Meteo 전국 주요 방역거점 일괄 수집', ?, ?, ?, ?, datetime('now'))`
  )
    .bind(
      snapshots.length,
      okCount,
      okCount > 0 ? 'SUCCESS' : 'PARTIAL',
      `${snapshots.length}개 주요 축산 거점 실시간 기상·대기질 수집 (${okCount}건 정상 응답)`
    )
    .run();

  return jsonResponse({ ok: true, snapshots });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    try {
      // Public APIs
      if (pathname === '/api/regions' && request.method === 'GET') {
        return await handleGetRegions(url, env);
      }
      if (pathname === '/api/calculate' && request.method === 'POST') {
        return await handleCalculate(request, env);
      }
      if (pathname === '/api/ingest/csv' && request.method === 'POST') {
        return await handleIngestCsv(request, env);
      }
      if (pathname === '/api/ingest/mafra' && request.method === 'POST') {
        return await handleIngestMafra(request, env);
      }
      if (pathname === '/api/news' && request.method === 'GET') {
        return await handleNews();
      }

      // Admin APIs
      if (pathname === '/api/admin/login' && request.method === 'POST') {
        return await handleAdminLogin(request, env);
      }
      if (pathname.startsWith('/api/admin/')) {
        const verified = await verifyAdminToken(request, env);
        if (!verified) {
          return errorResponse('인증 토큰이 유효하지 않거나 만료되었습니다.', 401);
        }
        if (pathname === '/api/admin/overview' && request.method === 'GET') {
          return await handleAdminOverview(env);
        }
        if (pathname === '/api/admin/reseed' && request.method === 'POST') {
          return await handleAdminReseed(env);
        }
        if (pathname === '/api/admin/collect-weather' && request.method === 'POST') {
          return await handleAdminCollectWeather(env);
        }
        return errorResponse('존재하지 않는 관리자 API 경로입니다.', 404);
      }

      // /admin clean URL -> serve public/admin.html
      if (pathname === '/admin' || pathname === '/admin/') {
        const adminUrl = new URL('/admin.html', url.origin);
        return env.ASSETS.fetch(new Request(adminUrl.toString(), request));
      }

      return env.ASSETS.fetch(request);
    } catch (err) {
      return errorResponse(`서버 내부 오류: ${err.message}`, 500);
    }
  },
};

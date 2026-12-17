// Open-Meteo 실시간 기상 / 7일 예보 / 대기질(PM10/PM2.5) 연동 및 전파위험도/최적 접종일 분석

import { getRegionCoords, WEATHER_HUBS } from './regions.js';

const WMO_WEATHER_LABELS = {
  0: '맑음',
  1: '대체로 맑음',
  2: '구름 조금',
  3: '흐림',
  45: '안개',
  48: '서리 안개',
  51: '약한 이슬비',
  53: '이슬비',
  55: '강한 이슬비',
  61: '약한 비',
  63: '비',
  65: '강한 비',
  71: '약한 눈',
  73: '눈',
  75: '강한 눈',
  80: '소나기',
  81: '강한 소나기',
  95: '뇌우',
};

function weatherLabel(code) {
  return WMO_WEATHER_LABELS[code] || '변동';
}

function getPmGrade(pm10, pm25) {
  if (pm10 > 80 || pm25 > 35) return '나쁨';
  if (pm10 > 30 || pm25 > 15) return '보통';
  return '좋음';
}

function evaluateDiseaseWeatherRisk(diseaseType, current, dailyFirst) {
  const wind = current.wind_speed_10m ?? 0; // km/h
  const humidity = current.relative_humidity_2m ?? 50;
  const temp = current.temperature_2m ?? 15;
  const rain = dailyFirst?.precipitation_sum ?? 0;

  let score = 25;
  const reasons = [];

  if (diseaseType === 'FMD') {
    // 구제역: 공기/비말 전파 → 강풍 + 고습도 + 서늘한 기온에서 생존/확산 위험 증가
    if (wind >= 20) {
      score += 32;
      reasons.push(`강풍(${wind.toFixed(1)}km/h)으로 에어로졸 비말 확산 우려`);
    } else if (wind >= 12) {
      score += 18;
      reasons.push(`중간 풍속(${wind.toFixed(1)}km/h) 주의`);
    }
    if (humidity >= 75) {
      score += 22;
      reasons.push(`고습도(${humidity}%)로 바이러스 외부 생존력 증가`);
    } else if (humidity >= 60) {
      score += 10;
    }
    if (temp >= 2 && temp <= 18) {
      score += 14;
      reasons.push(`저온·온화 구간(${temp.toFixed(1)}℃) 바이러스 안정성 상승`);
    }
    if (rain >= 10) {
      score -= 8;
      reasons.push(`강우(${rain.toFixed(1)}mm)로 부유 에어로졸 일부 세정`);
    }
  } else {
    // 럼피스킨병(LSD): 흡혈곤충(침파리·모기·진드기) 매개 → 온난·습윤·약풍 환경에서 매개충 활동 급증
    if (temp >= 18 && temp <= 32) {
      score += 30;
      reasons.push(`매개곤충 활동 최적 기온(${temp.toFixed(1)}℃)`);
    } else if (temp >= 12) {
      score += 15;
      reasons.push(`흡혈곤충 활동 가능 기온(${temp.toFixed(1)}℃)`);
    } else {
      score -= 10;
      reasons.push(`저기온(${temp.toFixed(1)}℃)으로 매개충 활동 둔화`);
    }
    if (humidity >= 65) {
      score += 20;
      reasons.push(`습윤 환경(${humidity}%)으로 매개충 번식 유리`);
    }
    if (wind < 14) {
      score += 16;
      reasons.push(`약풍(${wind.toFixed(1)}km/h)으로 흡혈곤충 비행·접근 용이`);
    }
    if (rain >= 15) {
      score -= 10;
      reasons.push(`강한 비(${rain.toFixed(1)}mm)로 일시적 매개충 비래 감소`);
    }
  }

  score = Math.max(10, Math.min(98, Math.round(score)));
  const level = score >= 70 ? '높음' : score >= 45 ? '보통' : '낮음';
  if (reasons.length === 0) {
    reasons.push('현재 기상 조건은 평균적인 방역 관리 범위입니다.');
  }

  return { score, level, reasons };
}

function pickOptimalVaccinationDays(daily, diseaseType) {
  const days = [];
  const dates = daily?.time || [];
  for (let i = 0; i < dates.length; i++) {
    const tMax = daily.temperature_2m_max?.[i] ?? 18;
    const tMin = daily.temperature_2m_min?.[i] ?? 8;
    const rain = daily.precipitation_sum?.[i] ?? 0;
    const windMax = daily.wind_speed_10m_max?.[i] ?? 12;
    const code = daily.weather_code?.[i] ?? 0;

    // 접종 적합도 점수 (100점 만점): 비 없음 + 강풍 없음 + 혹서/혹한 회피
    let suitability = 95;
    if (rain > 10) suitability -= 40;
    else if (rain > 2) suitability -= 20;
    else if (rain > 0.2) suitability -= 8;

    if (windMax > 28) suitability -= 25;
    else if (windMax > 18) suitability -= 12;

    if (tMax > 31 || tMin < -6) suitability -= 15;

    // 가축 스트레스 최소화 + 소독약/백신 콜드체인 유지 유리 조건
    suitability = Math.max(20, Math.min(99, Math.round(suitability)));

    days.push({
      date: dates[i],
      weather: weatherLabel(code),
      weatherCode: code,
      tempMin: tMin,
      tempMax: tMax,
      precipitationMm: rain,
      windMaxKmh: windMax,
      suitability,
      note:
        rain > 2
          ? '강수 예보로 야외 보정 및 소독 효율 저하 주의'
          : windMax > 20
            ? '강풍 주의 (차량·인력 이동 방역 강화)'
            : diseaseType === 'LSD' && tMax >= 20
              ? '매개충 기피제 병행 접종 권장'
              : '야외 일제 접종 및 소독 최적 기상',
    });
  }

  const sorted = [...days].sort((a, b) => b.suitability - a.suitability);
  return {
    recommendedDay: sorted[0] || null,
    forecast7d: days,
  };
}

export async function fetchWeatherAnalysis(lat, lng, diseaseType = 'FMD') {
  const forecastUrl =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}` +
    `&current=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m,weather_code,precipitation` +
    `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max` +
    `&timezone=Asia%2FSeoul&forecast_days=7`;

  const aqUrl =
    `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lng}` +
    `&current=pm10,pm2_5&timezone=Asia%2FSeoul`;

  try {
    const [fRes, aqRes] = await Promise.all([
      fetch(forecastUrl, { headers: { 'User-Agent': 'AegisFarm-KR/1.0' } }),
      fetch(aqUrl, { headers: { 'User-Agent': 'AegisFarm-KR/1.0' } }).catch(() => null),
    ]);

    if (!fRes.ok) {
      throw new Error(`Open-Meteo HTTP ${fRes.status}`);
    }

    const fData = await fRes.json();
    const aqData = aqRes && aqRes.ok ? await aqRes.json() : null;

    const current = fData.current || {};
    const pm10 = aqData?.current?.pm10 ?? null;
    const pm25 = aqData?.current?.pm2_5 ?? null;

    const { recommendedDay, forecast7d } = pickOptimalVaccinationDays(fData.daily, diseaseType);
    const risk = evaluateDiseaseWeatherRisk(diseaseType, current, {
      precipitation_sum: forecast7d[0]?.precipitationMm ?? 0,
    });

    return {
      ok: true,
      current: {
        temperature: current.temperature_2m ?? null,
        humidity: current.relative_humidity_2m ?? null,
        windSpeed: current.wind_speed_10m ?? null,
        windDirection: current.wind_direction_10m ?? null,
        precipitation: current.precipitation ?? 0,
        weather: weatherLabel(current.weather_code ?? 0),
        weatherCode: current.weather_code ?? 0,
        pm10,
        pm25,
        airGrade: pm10 !== null && pm25 !== null ? getPmGrade(pm10, pm25) : '정보없음',
      },
      risk,
      recommendedVaccination: recommendedDay,
      forecast7d,
    };
  } catch (err) {
    // 네트워크 장애 시에도 시뮬레이션이 끊기지 않도록 안전 폴백 반환
    const today = new Date();
    const fallbackDays = Array.from({ length: 7 }, (_, i) => {
      const d = new Date(today.getTime() + i * 86400000);
      return {
        date: d.toISOString().slice(0, 10),
        weather: '맑음(추정)',
        weatherCode: 1,
        tempMin: 6,
        tempMax: 16,
        precipitationMm: 0,
        windMaxKmh: 10,
        suitability: 85 - i,
        note: '실시간 기상 API 일시 지연 — 표준 방역 기준 적용',
      };
    });

    return {
      ok: false,
      error: err.message,
      current: {
        temperature: 12.5,
        humidity: 58,
        windSpeed: 9.4,
        windDirection: 270,
        precipitation: 0,
        weather: '기상 연동 대기',
        weatherCode: 1,
        pm10: 32,
        pm25: 16,
        airGrade: '보통',
      },
      risk: {
        score: 48,
        level: '보통',
        reasons: ['실시간 기상 API 응답 지연으로 표준 계절 평균치 기준 산출'],
      },
      recommendedVaccination: fallbackDays[0],
      forecast7d: fallbackDays,
    };
  }
}

export async function collectHubWeatherSnapshots() {
  const results = await Promise.all(
    WEATHER_HUBS.map(async (hub) => {
      const { lat, lng } = getRegionCoords(hub.sido, hub.sigun);
      const analysis = await fetchWeatherAnalysis(lat, lng, 'FMD');
      return {
        sido: hub.sido,
        sigun: hub.sigun,
        lat,
        lng,
        ok: analysis.ok,
        current: analysis.current,
        riskLevel: analysis.risk.level,
        riskScore: analysis.risk.score,
      };
    })
  );
  return results;
}

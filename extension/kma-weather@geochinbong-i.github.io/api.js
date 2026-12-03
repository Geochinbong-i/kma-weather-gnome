// SPDX-License-Identifier: GPL-2.0-or-later
// 왜: 기상청 · 에어코리아 호출을 확장(상단 바)과 앱이 함께 쓴다. GNOME Shell 모듈을 쓰지 않는다(앱에서도 불러오기 위해).
// 불변: 인증키는 ~/.config/kma-weather/kma.env 에서만 읽고(이전 판 위치 ~/.config/sugar-weather/ 도 봄), 로그 · 오류 글에 키를 넣지 않는다.
// 함정: 인코딩 키는 이미 URL 인코딩돼 있어 그대로 붙인다(다시 인코딩하면 거부). 키 오류는 JSON 이 아니라 XML 로 온다.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';

import * as L from './logic.js';

// 값: 인증키 파일 위치 — 앞의 것부터 찾는다. 둘째는 이전 판의 위치(호환).
const KEY_PATHS = [
    GLib.build_filenamev([GLib.get_user_config_dir(), 'kma-weather', 'kma.env']),
    GLib.build_filenamev([GLib.get_user_config_dir(), 'sugar-weather', 'kma.env']),
];
export const keyPath = () => KEY_PATHS.find(p => GLib.file_test(p, GLib.FileTest.EXISTS)) ?? KEY_PATHS[0];
const VIL = 'https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/';
const MID = 'https://apis.data.go.kr/1360000/MidFcstInfoService/';
const WRN = 'https://apis.data.go.kr/1360000/WthrWrnInfoService/';
const AIR = 'https://apis.data.go.kr/B552584/ArpltnInforInqireSvc/';
const MSG = 'https://apis.data.go.kr/1360000/VilageFcstMsgService/';

export function readKey() {
    try {
        const [ok, bytes] = GLib.file_get_contents(keyPath());
        if (!ok)
            return null;
        return L.parseEnv(new TextDecoder().decode(bytes)).KMA_SERVICE_KEY_ENCODED || null;
    } catch (e) {
        return null;
    }
}

export const isCancelled = e => Boolean(e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED));

export class Client {
    constructor(userAgent) {
        this._session = new Soup.Session({timeout: 15, user_agent: userAgent});
        this._cancel = new Gio.Cancellable();
    }

    close() {
        this._cancel.cancel();
        this._session.abort();
    }

    _get(url, key) {
        const msg = Soup.Message.new('GET', `${url}&serviceKey=${key}`);
        return new Promise((resolve, reject) => {
            this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this._cancel, (s, res) => {
                try {
                    const bytes = s.send_and_read_finish(res);
                    if (msg.get_status() !== Soup.Status.OK)
                        throw new Error(`HTTP ${msg.get_status()}`);
                    const text = new TextDecoder().decode(bytes.get_data());
                    let body;
                    try {
                        body = JSON.parse(text);
                    } catch (e) {
                        const m = text.match(/<returnAuthMsg>([^<]*)</);
                        throw new Error(m ? `인증 ${m[1]}` : 'JSON 아님');
                    }
                    const code = L.resultCode(body);
                    // 값: 03 = 자료 없음(빈 결과, 오류 아님)
                    if (code !== '00' && code !== '03')
                        throw new Error(`결과 코드 ${code}`);
                    resolve(L.items(body));
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    _vil(op, rows, base, r, key) {
        return this._get(`${VIL}${op}?dataType=JSON&pageNo=1&numOfRows=${rows}` +
            `&base_date=${base.date}&base_time=${base.time}&nx=${r.x}&ny=${r.y}`, key);
    }

    // 이번 시각 관측이 아직 없으면(자료 없음) 한 시간 전 관측. 돌려주는 항목의 baseTime 이 실제 관측 시각이다.
    async ncst(r, now, key) {
        const base = L.ncstBase(now);
        const items = await this._vil('getUltraSrtNcst', 20, base, r, key);
        if (items.some(i => i.category === 'T1H'))
            return items;
        return this._vil('getUltraSrtNcst', 20, L.prevNcstBase(base), r, key);
    }

    usfcst(r, now, key) {
        return this._vil('getUltraSrtFcst', 60, L.usfcstBase(now), r, key);
    }

    // 값: 1200줄 ≈ 3일 × 24시간 × 항목 12종 + 여유
    vilage(r, base, key) {
        return this._vil('getVilageFcst', 1200, base, r, key);
    }

    midTa(r, tmFc, key) {
        return this._get(`${MID}getMidTa?dataType=JSON&pageNo=1&numOfRows=10&regId=${r.ta}&tmFc=${tmFc}`, key);
    }

    midLand(r, tmFc, key) {
        return this._get(`${MID}getMidLandFcst?dataType=JSON&pageNo=1&numOfRows=10&regId=${r.land}&tmFc=${tmFc}`, key);
    }

    // 중기 기온 + 날씨를 같은 발표본으로. 이번 발표가 비어 있으면 바로 전 발표(12시간 전)로 한 번 더.
    // 불변: ta · land 는 늘 같은 tmFc — buildDaily 가 tmFc 로 며칠 뒤인지 센다.
    // 값: older = 전 발표본을 썼는지(앱은 이때 1시간 뒤 다시 확인한다).
    async mid(r, now, key) {
        const want = L.midTmFc(now);
        for (const tmFc of [want, L.prevMidTmFc(want)]) {
            const [ta, land] = await Promise.all([this.midTa(r, tmFc, key), this.midLand(r, tmFc, key)]);
            if (ta.length && land.length)
                return {tmFc, ta, land, older: tmFc !== want};
        }
        return {tmFc: want, ta: [], land: [], older: true};
    }

    // 전국 현재 특보 한 번에(약 80줄) — 우리 구역은 L.warnings 로 거른다.
    warnings(key) {
        return this._get(`${WRN}getPwnCd?dataType=JSON&pageNo=1&numOfRows=1000`, key);
    }

    // 기상 개황(통보문) — 시도별 발표 지점(r.stn). 최근 발표 1건.
    situation(r, key) {
        return this._get(`${MSG}getWthrSituation?dataType=JSON&pageNo=1&numOfRows=1&stnId=${r.stn}`, key);
    }

    // 에어코리아 미세먼지 예보 통보(오늘, 미세먼지). date = 'YYYY-MM-DD'
    airForecast(date, key) {
        return this._get(`${AIR}getMinuDustFrcstDspth?returnType=json&numOfRows=5&pageNo=1&informCode=PM10&searchDate=${date}`, key);
    }

    air(r, key) {
        return this._get(`${AIR}getCtprvnRltmMesureDnsty?returnType=json&numOfRows=300&pageNo=1&ver=1.3` +
            `&sidoName=${encodeURIComponent(r.air)}`, key);
    }
}

// ── 위젯 → 앱 공유 캐시 ──────────────────────────────────
// 왜: 위젯을 눌러 앱을 열면 위젯이 방금 받은 실황 · 예보 · 특보 · 대기질을 앱이 다시 받고 있었다(앱 첫 화면이 늦고 호출이 겹침).
// 불변: 키는 넣지 않는다 — 받은 자료(items)와 지역 이름 · 받은 시각만.
export const SHARED_PATH = GLib.build_filenamev([GLib.get_user_cache_dir(), 'kma-weather', 'latest.json']);

export function writeShared(obj) {
    try {
        GLib.mkdir_with_parents(GLib.path_get_dirname(SHARED_PATH), 0o700);
        const bytes = new GLib.Bytes(new TextEncoder().encode(JSON.stringify(obj)));
        // 함정: GNOME Shell 안에서는 동기 쓰기가 화면을 멈출 수 있어 비동기로.
        Gio.File.new_for_path(SHARED_PATH).replace_contents_bytes_async(bytes, null, false,
            Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null, (f, res) => {
                try {
                    f.replace_contents_finish(res);
                } catch (e) {
                    console.log(`[kma-weather] 공유 캐시 쓰기 실패: ${e.message}`);
                }
            });
    } catch (e) {
        console.log(`[kma-weather] 공유 캐시 쓰기 실패: ${e.message}`);
    }
}

// 같은 지역이고 maxAgeMs 안에 받은 것만. 아니면 null.
export function readShared(region, now, maxAgeMs) {
    try {
        const [ok, bytes] = GLib.file_get_contents(SHARED_PATH);
        if (!ok)
            return null;
        const s = JSON.parse(new TextDecoder().decode(bytes));
        return s?.v === 1 && s.region === region && now - s.at >= 0 && now - s.at < maxAgeMs ? s : null;
    } catch (e) {
        return null;
    }
}

// 지역 목록(regions.json)과 설정의 지역 이름 → 지역 하나. 없으면 첫 지역(서울 종로구 기본값과 같은 이름이 있으면 그것).
export function loadRegions(dir) {
    const [, bytes] = GLib.file_get_contents(GLib.build_filenamev([dir, 'regions.json']));
    return JSON.parse(new TextDecoder().decode(bytes));
}

export function findRegion(regions, name) {
    return regions.find(r => r.n === name) ?? regions.find(r => r.n === '서울특별시 종로구') ?? regions[0];
}

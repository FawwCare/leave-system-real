/**
 * 직원별 연차 갱신 기간 계산 (순수 함수, DB 접근 없음)
 * 휴가는 '신청한 날'이 아니라 '휴가를 쓰는 날'이 속한 연차 기간에서 차감한다.
 *   예) 2월 갱신 직원이 12월에 2월 1일 휴가를 신청 → 2월 1일부터 시작하는 새 연차에서 차감
 * 갱신일은 해당 월 1일이며, 갱신일 당일부터 새 연차로 계산한다.
 * 갱신되면 총 연차는 기본 15일(YEARLY_TOTALS 에 있는 직원은 그 일수)로 돌아간다. 관리자가 수정한 총 연차(보상 연차 등)는 수정한 그 기간에만 적용한다.
 * 갱신월이 없는 계정은 기간 구분 없이 전체 기록을 합산한다 (기존 방식).
 * 이름 ↔ 계정 연결은 직원 명부(FawwStaffRoster)를 사용하므로 staff-roster.js 다음에 로드한다.
 */
(function (root) {
    'use strict';

    // 갱신월 변경·직원 추가는 여기만 수정 (키 = staff-roster.js 의 key)
    const LEAVE_RESET_MONTHS = {
        '이지희': 1,
        '이동현': 2,
        '류재진': 2,
        '김동휘': 5,
        '나강현': 5,
        '문채이': 9,
        '장성진': 10,
        '민홍': 10
    };
    const DEFAULT_TOTAL = 15;
    // 매년 갱신되는 총 연차가 기본값과 다른 직원. 그 기간에 관리자가 수정하면 수정한 값이 우선
    const YEARLY_TOTALS = {
        '이지희': 17
    };
    // leaveTotalPeriod(총 연차가 적용되는 기간의 시작일) 기록이 없는 기존 총 연차는 이 날짜가 속한 기간의 값으로 본다
    const LEGACY_TOTAL_DATE = '2026-12-28';
    const COUNTED_STATUSES = ['approved', 'pending', 'cancel_requested'];
    const pad = (n) => String(n).padStart(2, '0');

    function todayString() {
        const d = new Date();
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    }

    function staffKeyOf(profile) {
        if (!profile || !root.FawwStaffRoster) return null;
        const hit = root.FawwStaffRoster.resolveToken(profile.displayName);
        return hit.status === 'matched' ? hit.key : null;
    }

    function resetMonthOf(profile) {
        return LEAVE_RESET_MONTHS[staffKeyOf(profile)] || null;
    }

    /** 날짜(YYYY-MM-DD)가 속한 연차 기간. end 는 다음 갱신일(기간에 포함되지 않음) */
    function periodOf(dateStr, resetMonth) {
        const m = /^(\d{4})-(\d{2})-\d{2}/.exec(String(dateStr || ''));
        if (!m || !resetMonth) return null;
        const year = Number(m[2]) >= resetMonth ? Number(m[1]) : Number(m[1]) - 1;
        return { start: `${year}-${pad(resetMonth)}-01`, end: `${year + 1}-${pad(resetMonth)}-01` };
    }

    /** 갱신될 때 받는 총 연차 */
    function yearlyTotalOf(profile) {
        return YEARLY_TOTALS[staffKeyOf(profile)] || DEFAULT_TOTAL;
    }

    function totalOf(profile, period) {
        if (!period) return root.parseTotalLeave(profile);
        const setFor = profile.leaveTotalPeriod || periodOf(LEGACY_TOTAL_DATE, resetMonthOf(profile)).start;
        if (setFor === period.start) return root.parseTotalLeave(profile);
        return yearlyTotalOf(profile);
    }

    /** dateStr 이 속한 기간의 총량·사용·잔여 */
    function balance(profile, uid, leaves, dateStr) {
        const period = periodOf(dateStr || todayString(), resetMonthOf(profile));
        let used = 0;
        Object.values(leaves || {}).forEach(l => {
            if (!l || l.uid !== uid || !COUNTED_STATUSES.includes(l.status)) return;
            if (period && !(l.date >= period.start && l.date < period.end)) return;
            used += Number(l.type) || 0;
        });
        const total = totalOf(profile, period);
        return { period, total, used, remain: total - used };
    }

    /** 현재 기간과 다음 기간의 잔여 (갱신월이 없으면 next 는 null) */
    function summary(profile, uid, leaves, today) {
        const current = balance(profile, uid, leaves, today || todayString());
        return { current, next: current.period ? balance(profile, uid, leaves, current.period.end) : null };
    }

    /** 오늘 기준으로 아직 시작하지 않은 연차에서 차감되는 휴가인지 */
    function isAfterRenewal(profile, dateStr, today) {
        const month = resetMonthOf(profile);
        const current = periodOf(today || todayString(), month), target = periodOf(dateStr, month);
        return !!(current && target && target.start > current.start);
    }

    /** 신청할 날짜들을 연차 기간별로 묶어 차감 전후 잔여를 계산 */
    function previewDeduction(profile, uid, leaves, dates, unit, today) {
        const month = resetMonthOf(profile), groups = {};
        if (!month) return [];
        dates.forEach(d => {
            const p = periodOf(d, month);
            if (p) (groups[p.start] = groups[p.start] || []).push(d);
        });
        return Object.keys(groups).sort().map(start => {
            const b = balance(profile, uid, leaves, start), days = groups[start].length * unit;
            return { period: b.period, days, before: b.remain, after: b.remain - days, afterRenewal: isAfterRenewal(profile, start, today) };
        });
    }

    root.LeavePeriod = { LEAVE_RESET_MONTHS, resetMonthOf, yearlyTotalOf, periodOf, balance, summary, isAfterRenewal, previewDeduction };
})(typeof window !== 'undefined' ? window : globalThis);

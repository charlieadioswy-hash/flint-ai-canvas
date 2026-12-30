// Product amounts are integer fen. One fen × one basis point × one point/yuan = one microcredit.
export function packageCredits(fen: number, pointsPerYuan: number, bonusBps: number) {
    if (!Number.isSafeInteger(fen) || fen <= 0 || !Number.isSafeInteger(pointsPerYuan) || pointsPerYuan <= 0 || !Number.isSafeInteger(bonusBps) || bonusBps < 0) return null;
    const amount = fen * pointsPerYuan * (10000 + bonusBps);
    return Number.isSafeInteger(amount) && amount <= 1e15 ? amount : null;
}
export function packageRate(fen: number, creditsMicrocredits: number) {
    if (!Number.isSafeInteger(fen) || fen <= 0 || !Number.isSafeInteger(creditsMicrocredits) || creditsMicrocredits < 0) return null;
    return creditsMicrocredits / 10000 / fen;
}

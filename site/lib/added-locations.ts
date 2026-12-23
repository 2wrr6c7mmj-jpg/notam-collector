// Locations collected in addition to the standard set (locations.ts), since 2026-12-23.
// The standard set stays as it is: the replayed past (history/) is built on exactly those locations.
// notam-auto-update holds the same file (notam-static-trial/src/lib/added-locations.ts); keep the two identical.
//
// Once published, a location may not be dropped from the payload: the assembler refuses a set that lost one.
// To stop asking FAA for these, set the repository variable MORE_LOCATIONS to "off"; their last records stay.
export const surroundingGroups = [
  { region: "香港", note: "香港FIR", codes: ["VHHK"] },
  { region: "ベトナム", note: "ホーチミンFIR、ハノイFIR", codes: ["VVHM","VVHN"] },
  { region: "カンボジア", note: "プノンペンFIR", codes: ["VDPF"] },
  { region: "シンガポール", note: "シンガポールFIR", codes: ["WSJC"] },
  { region: "マレーシア", note: "コタキナバルFIR", codes: ["WBFC"] },
  { region: "モンゴル", note: "ウランバートルFIR", codes: ["ZMUB"] },
  { region: "グアム・太平洋", note: "グアムとオークランド洋上FIR、グアム・北マリアナの基地と空港", codes: ["PGZU","KZAK","PGUA","PGUM","PGSN","PGRO"] },
  { region: "日本", note: "硫黄島", codes: ["RJAW"] },
] as const;
/** Major civil airports: mostly works, lighting and stands, so the site shows them only on request. */
export const airportGroups = [
  { region: "日本", codes: ["RJTT","RJAA","RJBB","RJCC","RJFF","RJGG","RJOO","RJBE","RJSS","RJCH","RJFT","RJFK","RJFM","RJFU","RJFR","RJOT","RJOM","RJOA","RJOB","RJNT","RJSN","RJCB","RJCK","RJEC","ROIG","ROMY","RORS","ROKJ"] },
  { region: "中国", codes: ["ZBAA","ZBAD","ZBTJ","ZSPD","ZSSS","ZGGG","ZGSZ","ZUUU","ZUTF","ZUCK","ZSHC","ZSNJ","ZSQD","ZYTL","ZYTX","ZYHB","ZSAM","ZSFZ","ZJHK","ZJSY","ZHHH","ZLXY","ZPPP","ZWWW"] },
  { region: "香港・マカオ", codes: ["VHHH","VMMC"] },
  { region: "台湾", codes: ["RCTP","RCKH","RCFN","RCBS","RCFG","RCMT","RCLY","RCGI","RCKW"] },
  { region: "韓国", codes: ["RKSI","RKSS","RKPC","RKPK","RKNY","RKJB","RKPU","RKTH"] },
  { region: "フィリピン", codes: ["RPLL"] },
  { region: "ロシア極東", codes: ["UHBB"] },
  { region: "ベトナム", codes: ["VVTS","VVNB","VVDN","VVCR"] },
  { region: "シンガポール", codes: ["WSSS"] },
  { region: "モンゴル", codes: ["ZMCK"] },
] as const;

export const surroundingCodes: string[] = surroundingGroups.flatMap((group) => [...group.codes]);
export const airportCodes: string[] = airportGroups.flatMap((group) => [...group.codes]);
export const addedCodes: string[] = [...surroundingCodes, ...airportCodes];

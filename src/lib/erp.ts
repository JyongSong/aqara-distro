import sql from 'mssql'

const config: sql.config = {
  server: process.env.ERP_SERVER!,
  port: Number(process.env.ERP_PORT) || 2023,
  database: 'NEOE',
  user: process.env.ERP_USER!,
  password: process.env.ERP_PASSWORD!,
  options: {
    trustServerCertificate: true,
    encrypt: false,
  },
  connectionTimeout: 10000,
  requestTimeout: 20000,
}

// Reuse pool across warm serverless invocations
let _pool: sql.ConnectionPool | null = null

export async function getErpPool(): Promise<sql.ConnectionPool> {
  if (_pool?.connected) return _pool
  _pool = await new sql.ConnectionPool(config).connect()
  return _pool
}

/** ERP 배송사 코드(CD_DLV_SHOP) → 택배사 이름 */
const CARRIER_NAMES: Record<string, string> = {
  '004': '한진택배',
  '055': 'CJ대한통운',
}

export function carrierName(code: string | null | undefined): string | null {
  if (!code) return null
  return CARRIER_NAMES[code.trim()] ?? null
}

/** 문자열에서 8자리 이상 숫자 덩어리(송장번호)를 추출해 set에 추가. 구분자: / , 줄바꿈 공백 */
function addTrackingNumbers(target: Set<string>, raw: string | null | undefined) {
  if (!raw) return
  raw.split(/[\/,\n]+/).forEach(part => {
    const d = part.replace(/\D/g, '')
    if (d.length >= 8) target.add(d)
  })
}

export type ErpShipmentInfo = {
  /** 복수 송장은 줄바꿈으로 구분 */
  trackingNo: string | null
  /** 택배사 이름 (알 수 없으면 null) */
  carrier: string | null
}

/**
 * 주문번호(SA_SOL.NO_ORDER_ON)로 ERP 송장번호/택배사 조회
 * 1순위: MM_QTIO (출고 수불) NO_SONG + CD_DLV_SHOP — 한진/CJ 모두 기록됨
 * 2순위: CZ_PU_INOUT_CONF_PROC (NO_SONG + DC_RMK) — 한진 연동 테이블
 * 3순위: CZ_SA_ORDER.NO_SONG
 */
export async function getErpShipmentInfo(orderNumber: string): Promise<ErpShipmentInfo> {
  try {
    const pool = await getErpPool()

    const solResult = await pool.request()
      .input('orderNumber', sql.VarChar(100), orderNumber)
      .query(`
        SELECT DISTINCT NO_SO, CD_COMPANY
        FROM NEOE.SA_SOL
        WHERE CD_COMPANY = '1000'
          AND NO_HST = 0
          AND NO_ORDER_ON = @orderNumber
      `)

    if (solResult.recordset.length === 0) {
      console.log(`[erp] No matching SA_SOL record found for NO_ORDER_ON = ${orderNumber}`)
      return { trackingNo: null, carrier: null }
    }

    const allTrackingNumbers = new Set<string>()
    let carrier: string | null = null

    for (const sol of solResult.recordset) {
      const noSo = sol.NO_SO as string | undefined
      const cdCompany = sol.CD_COMPANY as string | undefined
      if (!noSo || !cdCompany) continue

      const found = new Set<string>()

      // 1순위: MM_QTIO (NO_PSO_MGMT = 수주번호)
      const qtio = await pool.request()
        .input('noSo', sql.VarChar(100), noSo)
        .input('cdCompany', sql.VarChar(7), cdCompany)
        .query(`
          SELECT DISTINCT
            NULLIF(LTRIM(RTRIM(Q.NO_SONG)), '')     AS no_song,
            NULLIF(LTRIM(RTRIM(Q.CD_DLV_SHOP)), '') AS carrier_code
          FROM NEOE.MM_QTIO Q
          WHERE Q.CD_COMPANY = @cdCompany
            AND Q.NO_PSO_MGMT = @noSo
            AND NULLIF(LTRIM(RTRIM(Q.NO_SONG)), '') IS NOT NULL
        `)
      for (const row of qtio.recordset) {
        addTrackingNumbers(found, row.no_song)
        carrier ??= carrierName(row.carrier_code)
      }

      // 2순위: CZ_PU_INOUT_CONF_PROC via SA_GIRL
      if (found.size === 0) {
        const girlResult = await pool.request()
          .input('noSo', sql.VarChar(100), noSo)
          .input('cdCompany', sql.VarChar(7), cdCompany)
          .query(`
            SELECT DISTINCT NO_GIR
            FROM NEOE.SA_GIRL
            WHERE CD_COMPANY = @cdCompany
              AND NO_SO = @noSo
          `)
        const noGirList = girlResult.recordset.map(r => r.NO_GIR).filter(Boolean) as string[]

        if (noGirList.length > 0) {
          const request = pool.request()
          request.input('cdCompany', sql.VarChar(7), cdCompany)
          const paramNames = noGirList.map((_, i) => `gir_${i}`)
          paramNames.forEach((name, i) => request.input(name, sql.VarChar(100), noGirList[i]))

          const procResult = await request.query(`
            SELECT DISTINCT
              NULLIF(LTRIM(RTRIM(P.NO_SONG)), '') AS no_song,
              NULLIF(LTRIM(RTRIM(P.DC_RMK)),  '') AS dc_rmk
            FROM NEOE.CZ_PU_INOUT_CONF_PROC P
            WHERE P.CD_COMPANY = @cdCompany
              AND P.NO_RCV IN (${paramNames.map(p => `@${p}`).join(', ')})
              AND (NULLIF(LTRIM(RTRIM(P.NO_SONG)), '') IS NOT NULL
                OR NULLIF(LTRIM(RTRIM(P.DC_RMK)),  '') IS NOT NULL)
          `)
          for (const row of procResult.recordset) {
            addTrackingNumbers(found, row.no_song)
            addTrackingNumbers(found, row.dc_rmk)
          }
          // 이 테이블은 한진 연동 전용
          if (found.size > 0) carrier ??= CARRIER_NAMES['004']
        }
      }

      // 3순위: CZ_SA_ORDER.NO_SONG
      if (found.size === 0) {
        const r3 = await pool.request()
          .input('noSo', sql.VarChar(100), noSo)
          .input('cdCompany', sql.VarChar(7), cdCompany)
          .query(`
            SELECT DISTINCT
              NULLIF(LTRIM(RTRIM(CZ.NO_SONG)), '')     AS no_song,
              NULLIF(LTRIM(RTRIM(CZ.CD_DLV_SHOP)), '') AS carrier_code
            FROM NEOE.CZ_SA_ORDER CZ
            WHERE CZ.CD_COMPANY = @cdCompany
              AND CZ.NO_ORDER = @noSo
              AND NULLIF(LTRIM(RTRIM(CZ.NO_SONG)), '') IS NOT NULL
          `)
        for (const row of r3.recordset) {
          addTrackingNumbers(found, row.no_song)
          carrier ??= carrierName(row.carrier_code)
        }
      }

      found.forEach(n => allTrackingNumbers.add(n))
    }

    return {
      trackingNo: allTrackingNumbers.size > 0 ? Array.from(allTrackingNumbers).join('\n') : null,
      carrier,
    }
  } catch (error) {
    console.error(`[erp] Error fetching tracking number for ${orderNumber}:`, error)
    return { trackingNo: null, carrier: null }
  }
}

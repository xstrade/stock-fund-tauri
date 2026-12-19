declare module 'hqchart/lib/umychart.vue.js' {
  const hqchart: {
    JSChart: import('./hqStockChart').HQChartApi
    HQChartStyle: { GetStyleConfig(id: number): { KLine: { MaxMin: { Font: string } } } }
    STYLE_TYPE_ID: { WHITE_ID: number }
  }
  export default hqchart
}

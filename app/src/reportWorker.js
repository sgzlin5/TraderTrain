import { computeReportData } from './report.js';

self.onmessage = ({ data }) => {
  try {
    const { trades, initial, journal, mixedContracts } = data;
    self.postMessage({ result: computeReportData(trades, initial, journal, mixedContracts) });
  } catch (error) {
    self.postMessage({ error: String(error?.message || error) });
  }
};

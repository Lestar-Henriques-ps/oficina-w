import { PDFDocument, registerStdFonts } from 'pdfkit';
import Helvetica from 'pdfkit/standard-fonts/Helvetica';
import HelveticaBold from 'pdfkit/standard-fonts/HelveticaBold';

registerStdFonts(Helvetica, HelveticaBold);

const money = (value) => Number(value || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const clean = (value) => String(value ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
const statusLabel = { waiting: 'Na fila', in_progress: 'Em execução', completed: 'Concluída' };

/** Produces a client copy by default; costs and commission require internal: true. */
export async function createOrderPdf({ order, summary, customer = {}, company = {}, stock = [], internal = false }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margins: { top: 76, bottom: 48, left: 42, right: 42 }, bufferPages: true, info: { Title: `${order.number} · Ordem de serviço`, Author: clean(company.name || 'Oficina'), Subject: internal ? 'Resumo gerencial interno da ordem de serviço' : 'Ordem de serviço' } });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const width = doc.page.width - 84;
    let y = 88;
    const drawHeader = () => {
      doc.save().rect(0, 0, doc.page.width, 56).fill('#252A32');
      doc.fillColor('#F07A3C').font('Helvetica-Bold').fontSize(18).text('oficina', 42, 17, { lineBreak: false });
      doc.fillColor('#FFFFFF').font('Helvetica').fontSize(9).text(clean(company.name || 'Minha oficina'), 170, 23, { width: width - 128, align: 'right', lineBreak: false });
      doc.restore();
      y = 78;
      doc.y = y;
    };
    const newPage = () => { doc.addPage(); y = 78; };
    doc.on('pageAdded', drawHeader);
    const ensure = (height) => { if (y + height > doc.page.height - 55) newPage(); };
    const label = (value) => {
      ensure(32);
      doc.fillColor('#A9440C').font('Helvetica-Bold').fontSize(9).text(clean(value).toUpperCase(), 42, y, { width });
      y += 21;
    };
    const pair = (key, value) => {
      if (!value && value !== 0) return;
      doc.font('Helvetica').fontSize(10);
      const height = Math.max(16, doc.heightOfString(clean(value), { width: width - 132 }) + 4);
      ensure(height);
      doc.fillColor('#697180').text(clean(key), 42, y, { width: 125 });
      doc.fillColor('#242A33').text(clean(value), 174, y, { width: width - 132 });
      y += height;
    };
    const totalLine = (key, value, { strong = false, accent = false } = {}) => {
      ensure(strong ? 30 : 22);
      if (strong) doc.save().roundedRect(298, y - 5, width - 256, 29, 4).fill('#F4F5F7').restore();
      doc.font(strong ? 'Helvetica-Bold' : 'Helvetica').fontSize(strong ? 12 : 10).fillColor(accent ? '#B44C0D' : '#252A32');
      doc.text(clean(key), 306, y, { width: 130 });
      doc.text(money(value), 435, y, { width: doc.page.width - 477, align: 'right' });
      y += strong ? 34 : 21;
    };
    try {
      drawHeader();
      doc.font('Helvetica-Bold').fontSize(22).fillColor('#202631').text(`Ordem de serviço ${clean(order.number)}`, 42, y, { width });
      y += 31;
      doc.font('Helvetica').fontSize(10).fillColor('#697180').text(`${statusLabel[order.status] || order.status} · ${new Date(order.createdAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}${internal ? ' · USO INTERNO' : ''}`, 42, y, { width });
      y += 28;
      label('Atendimento');
      pair('Cliente', customer.name || order.customerName);
      pair('CPF/CNPJ', customer.document);
      pair('Telefone', customer.phone);
      pair('Veículo', [order.vehicleLabel, order.plate].filter(Boolean).join(' · ') || 'Não informado');
      pair('Responsável', order.mechanicName || 'A definir');
      pair('Oficina', [company.name, company.document, company.municipality].filter(Boolean).join(' · '));
      y += 12;
      label('Peças e serviços');
      const tableHeader = () => {
        ensure(28);
        doc.save().rect(42, y - 5, width, 25).fill('#F0F2F5').restore();
        doc.font('Helvetica-Bold').fontSize(9).fillColor('#545D6C');
        doc.text('DESCRIÇÃO', 50, y, { width: 258 });
        doc.text('QTD.', 309, y, { width: 43, align: 'right' });
        doc.text('UNITÁRIO', 364, y, { width: 80, align: 'right' });
        doc.text('TOTAL', 456, y, { width: 88, align: 'right' });
        y += 29;
      };
      tableHeader();
      for (const item of order.items) {
        doc.font('Helvetica').fontSize(10);
        const titleHeight = doc.heightOfString(clean(item.description), { width: 250 });
        const rowHeight = Math.max(40, titleHeight + 23);
        if (y + rowHeight > doc.page.height - 60) { newPage(); tableHeader(); }
        doc.font('Helvetica').fontSize(10).fillColor('#252A32').text(clean(item.description), 50, y, { width: 250 });
        doc.fontSize(8).fillColor('#697180').text(item.kind === 'part' ? 'Peça / produto' : `Serviço${item.hours ? ` · ${item.hours} h previstas` : ''}`, 50, y + titleHeight + 3, { width: 250 });
        doc.fontSize(10).fillColor('#252A32').text(Number(item.quantity).toLocaleString('pt-BR'), 309, y, { width: 43, align: 'right' });
        doc.text(money(item.unitPrice), 364, y, { width: 80, align: 'right' });
        doc.font('Helvetica-Bold').text(money(item.total), 456, y, { width: 88, align: 'right' });
        y += rowHeight;
        doc.save().moveTo(42, y - 7).lineTo(doc.page.width - 42, y - 7).strokeColor('#E3E6EB').lineWidth(0.5).stroke().restore();
      }
      y += 8;
      totalLine('Subtotal', order.subtotal);
      if (order.discount) totalLine('Desconto', -order.discount);
      totalLine('Total da OS', order.total, { strong: true, accent: true });
      if (internal && summary) {
        y += 8;
        label('Resultado gerencial estimado');
        pair('Receita de peças', money(summary.partsRevenue));
        pair('Receita de serviços', money(summary.servicesRevenue));
        pair('Custo das peças', money(summary.partsCost));
        pair('Comissão / produtos', money(summary.productCommission));
        pair('Comissão / serviços', money(summary.serviceCommission));
        pair('Comissão / horas', money(summary.hourCommission));
        pair('Comissões totais', money(summary.totalCommission));
        pair('Resultado da oficina', `${money(summary.grossContribution)} (${Number(summary.grossContributionPercent).toLocaleString('pt-BR')}%)`);
        pair('Critério', summary.explanation);
        for (const warning of summary.warnings || []) pair('Atenção', warning);
        const shortages = stock.filter((item) => item.shortage > 0);
        if (shortages.length) pair('Peças pendentes', shortages.map((item) => `${item.description}: ${item.shortage}`).join('; '));
      }
      if (order.notes) {
        y += 10;
        label('Observações');
        doc.font('Helvetica').fontSize(10).fillColor('#394250').text(clean(order.notes), 42, y, { width, lineGap: 4 });
        y = doc.y + 16;
      }
      ensure(90);
      y += 20;
      doc.save().moveTo(42, y).lineTo(275, y).strokeColor('#ADB4BF').stroke().restore();
      doc.font('Helvetica').fontSize(9).fillColor('#697180').text('Assinatura / ciência do cliente', 42, y + 8, { width: 233, align: 'center' });
      y += 32;
      doc.fontSize(8).fillColor('#697180').text('Documento de ordem de serviço. Não substitui documento fiscal.', 42, y, { width });
      const range = doc.bufferedPageRange();
      for (let index = range.start; index < range.start + range.count; index++) {
        doc.switchToPage(index);
        // Footer lives outside the content margin; prevent PDFKit from flowing it to another page.
        const bottomMargin = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        doc.font('Helvetica').fontSize(8).fillColor('#89919D').text(`${clean(order.number)}${internal ? ' · Uso interno' : ''} · Oficina`, 42, doc.page.height - 29, { lineBreak: false, height: 12 });
        doc.text(`${index + 1} / ${range.count}`, doc.page.width - 92, doc.page.height - 29, { width: 50, align: 'right', lineBreak: false, height: 12 });
        doc.page.margins.bottom = bottomMargin;
      }
      doc.end();
    } catch (error) {
      doc.destroy();
      reject(error);
    }
  });
}

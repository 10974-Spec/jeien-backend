const PDFDocument = require('pdfkit');

const invoicePaymentStatus = (order) => (order && (order.isPaid || order.paymentStatus === 'PAID' || order.invoiceStatus === 'PAID')) ? 'PAID' : 'PENDING';

// Buyer lines for the invoice. Guests have phone + shipping address and
// usually no email: show what exists, never a fabricated email.
const invoiceBuyerLines = (order = {}) => {
    const addr = order.shippingAddress || {};
    const name = order.guestName || order.userName || addr.fullName
        || (order.user && typeof order.user === 'object' ? order.user.name : null);
    const phone = order.guestPhone || order.buyerPhone || order.userPhone || addr.phone
        || (order.user && typeof order.user === 'object' ? order.user.phone : null);
    const email = order.guestEmail || order.userEmail
        || (order.user && typeof order.user === 'object' ? order.user.email : null);
    const addressText = [addr.address, addr.street, addr.estate, addr.area,
        addr.town, addr.city, addr.county, addr.country].filter(Boolean).join(', ');
    const lines = ['Bill To:'];
    if (name) lines.push(String(name));
    if (phone) lines.push(`Phone: ${phone}`);
    if (email) lines.push(`Email: ${email}`);
    if (addressText) lines.push(`Shipping Address: ${addressText}`);
    const sellers = (order.sellerContact || []).filter((x) => x && x.phone);
    if (sellers.length) {
        lines.push(`Seller contact (call/WhatsApp): ${sellers.map((x) => `${x.storeName || x.name || 'Seller'} ${x.phone}`).join('; ')}`);
    } else if (order.supportContact?.phone) {
        lines.push(`Seller contact (call/WhatsApp): ${order.supportContact.phone}`);
    }
    if (order.manualInstructions) lines.push(order.manualInstructions);
    return lines;
};

const generateInvoice = (order, res) => {
    const doc = new PDFDocument({ margin: 50 });

    let filename = `Invoice-${order._id}.pdf`;
    filename = encodeURIComponent(filename);

    // Stream response
    res.setHeader('Content-disposition', 'attachment; filename="' + filename + '"');
    res.setHeader('Content-type', 'application/pdf');

    doc.pipe(res);

    // Header
    doc
        .fillColor('#444444')
        .fontSize(20)
        .text('Jeien Agencies', 110, 57)
        .fontSize(10)
        .text('123 Main Street', 200, 65, { align: 'right' })
        .text('Nairobi, Kenya', 200, 80, { align: 'right' })
        .moveDown();

    // Invoice Info
    doc.fontSize(20).text('Invoice', 50, 160);
    doc
        .fontSize(10)
        .text(`Invoice Number: ${order._id}`, 50, 200)
        .text(`Invoice Date: ${new Date().toLocaleDateString()}`, 50, 215)
        .text(`Payment Status: ${invoicePaymentStatus(order)}`, 50, 230)
        .text(`Balance Due: ${invoicePaymentStatus(order) === 'PAID' ? '0.00' : Number(order.totalPrice || 0).toFixed(2)}`, 50, 245)
        .text(`Payment Method: ${order.paymentMethod || 'M-Pesa'}`, 50, 260)
        .moveDown();
    const buyerLines = invoiceBuyerLines(order);
    doc.fontSize(10).text(buyerLines.join('\n'), 50, 278, { width: 500 });

    // Table Header
    const tableTop = Math.max(400, 278 + buyerLines.join(' ').length / 95 * 14 + 30);
    doc.font('Helvetica-Bold');
    doc
        .text('Item', 50, tableTop)
        .text('Quantity', 300, tableTop)
        .text('Price', 350, tableTop) // Adjusted X position
        .text('Total', 450, tableTop); // Adjusted X position used to be 400

    // Table Lines
    doc
        .strokeColor('#aaaaaa')
        .lineWidth(1)
        .moveTo(50, tableTop + 15)
        .lineTo(550, tableTop + 15)
        .stroke();

    // Items
    let i = 0;
    doc.font('Helvetica');
    for (const item of order.orderItems || []) {
        const y = tableTop + 30 + (i * 30);
        doc
            .text(item.name, 50, y)
            .text(String(item.quantity), 300, y)
            .text(Number(item.price || 0).toFixed(2), 350, y)
            .text((Number(item.price || 0) * Number(item.quantity || 0)).toFixed(2), 450, y);
        i++;
    }

    // Total
    const subtotalPosition = tableTop + (i + 1) * 30;
    doc.font('Helvetica-Bold');
    doc.text('Total:', 350, subtotalPosition);
    doc.text(Number(order.totalPrice || 0).toFixed(2), 450, subtotalPosition);

    doc.end();
};

generateInvoice.invoicePaymentStatus = invoicePaymentStatus;
generateInvoice.invoiceBuyerLines = invoiceBuyerLines;
module.exports = generateInvoice;

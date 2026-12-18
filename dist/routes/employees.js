"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const prisma_1 = __importDefault(require("../prisma"));
const auth_1 = require("../middleware/auth");
const auditLogger_1 = require("../utils/auditLogger");
const whatsappNotification_1 = require("../services/whatsappNotification");
const contractNormalizer_1 = require("../services/contractNormalizer");
const employeeLevel_1 = require("../lib/employeeLevel");
const router = (0, express_1.Router)();
function toUtcDayKey(d) {
    return d.toISOString().slice(0, 10);
}
function parseBulkImportRows(employees) {
    let failedCount = 0;
    const errors = [];
    const warnings = [];
    const empMap = new Map();
    const isoPattern = /^\d{4}-\d{2}-\d{2}$/;
    for (const emp of employees) {
        if (!emp.nik || !emp.name || !emp.department || !emp.position || !emp.employmentType || !emp.joinDate) {
            failedCount++;
            errors.push(`Baris dengan NIK ${emp.nik || 'N/A'}: Data tidak lengkap (wajib: NIK, Nama, Departemen, Jabatan, Jenis, Tanggal Join).`);
            continue;
        }
        const joinDate = new Date(String(emp.joinDate));
        if (isNaN(joinDate.getTime()) || !isoPattern.test(String(emp.joinDate))) {
            failedCount++;
            errors.push(`Baris dengan NIK ${emp.nik}: JoinDate '${emp.joinDate}' tidak valid. Gunakan format YYYY-MM-DD.`);
            continue;
        }
        const nik = String(emp.nik).trim();
        const cleanEmail = emp.email && String(emp.email).trim() !== '' ? String(emp.email).trim() : null;
        const cleanPhone = emp.phone && String(emp.phone).trim() !== '' ? String(emp.phone).trim() : null;
        const department = String(emp.department).trim();
        const position = String(emp.position).trim();
        const level = emp.level && String(emp.level).trim() !== '' ? String(emp.level).trim() : (0, employeeLevel_1.determineEmployeeLevel)(position);
        const rawType = String(emp.employmentType || '').trim().toUpperCase();
        const statusStr = String(emp.contractNotes || emp.status || '').trim();
        const isRowPKWTT = rawType.includes('TETAP') || rawType.includes('PKWTT') ||
            statusStr.toLowerCase().includes('pkwtt') ||
            statusStr.toLowerCase().includes('tetap');
        const rowContractType = isRowPKWTT ? 'PKWTT' : (rawType.includes('MAGANG') ? 'MAGANG' : 'PKWT');
        if (!empMap.has(nik)) {
            empMap.set(nik, {
                nik,
                name: String(emp.name).trim(),
                email: cleanEmail,
                phone: cleanPhone,
                department,
                position,
                level,
                employmentType: rowContractType,
                joinDate,
                contracts: [],
            });
        }
        const currentEmp = empMap.get(nik);
        if (!currentEmp.email && cleanEmail)
            currentEmp.email = cleanEmail;
        if (!currentEmp.phone && cleanPhone)
            currentEmp.phone = cleanPhone;
        if (isRowPKWTT) {
            currentEmp.employmentType = 'PKWTT';
        }
        const rawContractNo = emp.contractNumber && String(emp.contractNumber).trim() !== '' ? String(emp.contractNumber).trim() : null;
        if (emp.contractStartDate) {
            const sDate = new Date(String(emp.contractStartDate));
            if (isNaN(sDate.getTime())) {
                warnings.push(`NIK ${nik} (${currentEmp.name}): Format Tgl Mulai Kontrak '${emp.contractStartDate}' tidak valid.`);
            }
            else {
                let eDate = null;
                if (emp.contractEndDate) {
                    const parsedEnd = new Date(String(emp.contractEndDate));
                    if (!isNaN(parsedEnd.getTime())) {
                        eDate = parsedEnd;
                    }
                }
                if (!eDate && isRowPKWTT) {
                    eDate = new Date('2099-12-31T00:00:00.000Z');
                }
                else if (!eDate) {
                    eDate = new Date(sDate.getTime() + 365 * 86400000);
                }
                if (toUtcDayKey(sDate) > toUtcDayKey(eDate)) {
                    warnings.push(`NIK ${nik} (${currentEmp.name}): Tgl Berakhir (${toUtcDayKey(eDate)}) lebih awal dari Tgl Mulai (${toUtcDayKey(sDate)}).`);
                }
                currentEmp.contracts.push({
                    contractNumber: rawContractNo,
                    startDate: sDate,
                    endDate: eDate,
                    statusStr,
                    contractType: rowContractType,
                });
            }
        }
    }
    return { empMap, failedCount, errors, warnings };
}
// GET /api/employees
router.get('/', auth_1.authenticateJWT, async (req, res) => {
    try {
        const { search, department, employmentType, status, dateFrom, dateTo, sortBy, sortOrder } = req.query;
        if (req.user?.role === 'USER') {
            if (!req.user.employeeId) {
                return res.status(404).json({ error: 'Data karyawan tidak terhubung dengan akun ini.' });
            }
            const emp = await prisma_1.default.employee.findUnique({
                where: { id: req.user.employeeId },
                include: {
                    contracts: {
                        orderBy: [{ sequence: 'asc' }],
                    },
                    submissions: {
                        orderBy: { createdAt: 'desc' },
                    },
                },
            });
            return res.json({ employees: emp ? [emp] : [], total: emp ? 1 : 0 });
        }
        const whereClause = {};
        if (search) {
            const q = String(search).trim();
            whereClause.OR = [
                { name: { contains: q, mode: 'insensitive' } },
                { nik: { contains: q, mode: 'insensitive' } },
                { email: { contains: q, mode: 'insensitive' } },
                { phone: { contains: q, mode: 'insensitive' } },
                { department: { contains: q, mode: 'insensitive' } },
                { position: { contains: q, mode: 'insensitive' } },
                { level: { contains: q, mode: 'insensitive' } },
                {
                    contracts: {
                        some: {
                            contractNumber: { contains: q, mode: 'insensitive' },
                        },
                    },
                },
            ];
        }
        if (department) {
            whereClause.department = String(department);
        }
        if (employmentType) {
            whereClause.employmentType = employmentType;
        }
        if (status) {
            whereClause.contracts = {
                some: {
                    status: status,
                },
            };
        }
        if (dateFrom || dateTo) {
            const dateFilter = {};
            if (dateFrom) {
                dateFilter.gte = new Date(String(dateFrom) + 'T00:00:00.000Z');
            }
            if (dateTo) {
                dateFilter.lte = new Date(String(dateTo) + 'T23:59:59.999Z');
            }
            whereClause.joinDate = dateFilter;
        }
        const orderDir = sortOrder === 'desc' ? 'desc' : 'asc';
        let orderByClause = { name: orderDir };
        if (sortBy === 'nik') {
            orderByClause = { nik: orderDir };
        }
        else if (sortBy === 'createdAt') {
            orderByClause = { createdAt: orderDir };
        }
        else if (sortBy === 'joinDate') {
            orderByClause = { joinDate: orderDir };
        }
        else if (sortBy === 'department') {
            orderByClause = { department: orderDir };
        }
        const employees = await prisma_1.default.employee.findMany({
            where: whereClause,
            include: {
                contracts: {
                    orderBy: [{ sequence: 'asc' }],
                },
                user: {
                    select: { id: true, email: true, role: true, isActive: true },
                },
            },
            orderBy: orderByClause,
        });
        return res.json({ employees, total: employees.length });
    }
    catch (error) {
        console.error('Error fetching employees:', error);
        return res.status(500).json({ error: 'Gagal mengambil data karyawan.' });
    }
});
// GET /api/employees/:id
router.get('/:id', auth_1.authenticateJWT, async (req, res) => {
    try {
        const id = String(req.params.id);
        if (req.user?.role === 'USER' && req.user.employeeId !== id) {
            return res.status(403).json({ error: 'Anda hanya dapat melihat data profil pribadi Anda.' });
        }
        const employee = await prisma_1.default.employee.findUnique({
            where: { id },
            include: {
                contracts: {
                    include: {
                        history: {
                            orderBy: { createdAt: 'desc' },
                        },
                    },
                    orderBy: [{ sequence: 'asc' }],
                },
                submissions: {
                    orderBy: { createdAt: 'desc' },
                },
                user: {
                    select: { id: true, email: true, role: true, isActive: true },
                },
            },
        });
        if (!employee) {
            return res.status(404).json({ error: 'Karyawan tidak ditemukan.' });
        }
        return res.json(employee);
    }
    catch (error) {
        return res.status(500).json({ error: 'Gagal mengambil detail karyawan.' });
    }
});
// POST /api/employees/:id/send-whatsapp — build wa.me link for the employee's phone
router.post('/:id/send-whatsapp', auth_1.authenticateJWT, (0, auth_1.requireRole)(['ADMIN', 'MANAGEMENT']), async (req, res) => {
    try {
        const id = String(req.params.id);
        const employee = await prisma_1.default.employee.findUnique({ where: { id } });
        if (!employee) {
            return res.status(404).json({ error: 'Karyawan tidak ditemukan.' });
        }
        const phone = employee.phone;
        if (!phone) {
            return res.status(400).json({ error: 'Karyawan ini belum memiliki nomor telepon.' });
        }
        const message = [
            `*Informasi Karyawan*`,
            `*${employee.name}*`,
            '',
            `NIK: ${employee.nik}`,
            `Departemen: ${employee.department}`,
            `Jabatan: ${employee.position}`,
            `Email: ${employee.email}`,
            `Tipe Kontrak: ${employee.employmentType}`,
            `Tanggal Bergabung: ${new Date(employee.joinDate).toISOString().split('T')[0]}`,
            '',
            'Pesan ini dikirim melalui sistem monitoring kontrak PKWT.',
        ].join('\n');
        const link = (0, whatsappNotification_1.buildWhatsAppLink)(phone, message);
        if (!link) {
            return res.status(400).json({ error: 'Nomor WhatsApp karyawan tidak valid.' });
        }
        await prisma_1.default.notificationLog.create({
            data: {
                recipient: phone,
                channel: 'WHATSAPP',
                status: 'SENT',
                message: link,
            },
        });
        await (0, auditLogger_1.logAudit)(req.user?.id, 'SEND_WHATSAPP', 'EMPLOYEE', `WhatsApp link dibuka untuk ${employee.name} (${phone})`, req.ip || '');
        return res.json({ link, phone });
    }
    catch (error) {
        return res.status(500).json({ error: 'Gagal membuat link WhatsApp.' });
    }
});
// POST /api/employees
router.post('/', auth_1.authenticateJWT, (0, auth_1.requireRole)(['ADMIN', 'MANAGEMENT']), async (req, res) => {
    try {
        const { nik, name, email, phone, department, position, level, employmentType, joinDate } = req.body;
        if (!nik || !name || !department || !position || !employmentType || !joinDate) {
            return res.status(400).json({ error: 'Field wajib: NIK, Nama, Departemen, Jabatan, Jenis Hubungan Kerja, dan Tanggal Join.' });
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(joinDate)) || isNaN(new Date(joinDate).getTime())) {
            return res.status(400).json({ error: 'Tanggal join tidak valid. Gunakan format YYYY-MM-DD.' });
        }
        const existingNik = await prisma_1.default.employee.findUnique({ where: { nik } });
        if (existingNik) {
            return res.status(400).json({ error: `Karyawan dengan NIK '${nik}' sudah terdaftar.` });
        }
        const cleanEmail = email && String(email).trim() !== '' ? String(email).trim() : null;
        const cleanPhone = phone && String(phone).trim() !== '' ? String(phone).trim() : null;
        if (cleanEmail) {
            const existingEmail = await prisma_1.default.employee.findUnique({ where: { email: cleanEmail } });
            if (existingEmail) {
                return res.status(400).json({ error: `Karyawan dengan Email '${cleanEmail}' sudah terdaftar.` });
            }
        }
        // Auto-upsert position master
        if (position) {
            await prisma_1.default.position.upsert({
                where: { name: String(position).trim() },
                update: {},
                create: { name: String(position).trim() },
            }).catch(() => { });
        }
        const employee = await prisma_1.default.employee.create({
            data: {
                nik,
                name,
                email: cleanEmail,
                phone: cleanPhone,
                department,
                position,
                level: level && String(level).trim() !== '' ? String(level).trim() : (0, employeeLevel_1.determineEmployeeLevel)(position),
                employmentType,
                joinDate: new Date(joinDate),
            },
        });
        await (0, auditLogger_1.logAudit)(req.user?.id, 'CREATE_EMPLOYEE', 'EMPLOYEE', `Created employee ${employee.name} (${employee.nik})`, req.ip || '');
        return res.status(201).json({ message: 'Karyawan berhasil ditambahkan.', employee });
    }
    catch (error) {
        console.error('Error creating employee:', error);
        return res.status(500).json({ error: 'Gagal menambahkan karyawan.' });
    }
});
// PUT /api/employees/:id
router.put('/:id', auth_1.authenticateJWT, (0, auth_1.requireRole)(['ADMIN', 'MANAGEMENT']), async (req, res) => {
    try {
        const id = String(req.params.id);
        const { name, email, phone, department, position, level, employmentType, joinDate } = req.body;
        const existing = await prisma_1.default.employee.findUnique({ where: { id } });
        if (!existing) {
            return res.status(404).json({ error: 'Karyawan tidak ditemukan.' });
        }
        const cleanEmail = email !== undefined
            ? (email && String(email).trim() !== '' ? String(email).trim() : null)
            : existing.email;
        const cleanPhone = phone !== undefined
            ? (phone && String(phone).trim() !== '' ? String(phone).trim() : null)
            : existing.phone;
        if (cleanEmail && cleanEmail !== existing.email) {
            const existingEmail = await prisma_1.default.employee.findUnique({ where: { email: cleanEmail } });
            if (existingEmail) {
                return res.status(400).json({ error: `Karyawan dengan Email '${cleanEmail}' sudah terdaftar.` });
            }
        }
        // Auto-upsert position master
        if (position) {
            await prisma_1.default.position.upsert({
                where: { name: String(position).trim() },
                update: {},
                create: { name: String(position).trim() },
            }).catch(() => { });
        }
        const updated = await prisma_1.default.employee.update({
            where: { id },
            data: {
                name: name || existing.name,
                email: cleanEmail,
                phone: cleanPhone,
                department: department || existing.department,
                position: position || existing.position,
                level: level !== undefined ? level : existing.level,
                employmentType: employmentType || existing.employmentType,
                joinDate: joinDate ? new Date(joinDate) : existing.joinDate,
            },
        });
        await (0, auditLogger_1.logAudit)(req.user?.id, 'UPDATE_EMPLOYEE', 'EMPLOYEE', `Updated employee ${updated.name} (${updated.nik})`, req.ip || '');
        return res.json({ message: 'Data karyawan berhasil diperbarui.', employee: updated });
    }
    catch (error) {
        return res.status(500).json({ error: 'Gagal memperbarui data karyawan.' });
    }
});
// DELETE /api/employees/:id
router.delete('/:id', auth_1.authenticateJWT, (0, auth_1.requireRole)(['ADMIN']), async (req, res) => {
    try {
        const id = String(req.params.id);
        const existing = await prisma_1.default.employee.findUnique({ where: { id } });
        if (!existing) {
            return res.status(404).json({ error: 'Karyawan tidak ditemukan.' });
        }
        await prisma_1.default.employee.delete({ where: { id } });
        await (0, auditLogger_1.logAudit)(req.user?.id, 'DELETE_EMPLOYEE', 'EMPLOYEE', `Deleted employee ${existing.name} (${existing.nik})`, req.ip || '');
        return res.json({ message: 'Karyawan berhasil dihapus.' });
    }
    catch (error) {
        return res.status(500).json({ error: 'Gagal menghapus data karyawan.' });
    }
});
// POST /api/employees/bulk-import/preview
router.post('/bulk-import/preview', auth_1.authenticateJWT, (0, auth_1.requireRole)(['ADMIN', 'MANAGEMENT']), async (req, res) => {
    try {
        const { employees, importMode } = req.body;
        const mode = importMode === 'replace' ? 'replace' : 'merge';
        if (!Array.isArray(employees) || employees.length === 0) {
            return res.status(400).json({ error: 'Data karyawan untuk pratinjau tidak valid atau kosong.' });
        }
        const { empMap, errors, warnings } = parseBulkImportRows(employees);
        const niks = Array.from(empMap.keys());
        const existingEmps = niks.length > 0
            ? await prisma_1.default.employee.findMany({
                where: { nik: { in: niks } },
                select: {
                    id: true,
                    nik: true,
                    name: true,
                    contracts: {
                        orderBy: [{ startDate: 'asc' }, { sequence: 'asc' }],
                        select: { id: true, contractNumber: true, startDate: true, endDate: true, sequence: true },
                    },
                },
            })
            : [];
        const existingByNik = new Map(existingEmps.map((e) => [e.nik, e]));
        let newEmployees = 0;
        let existingEmployees = 0;
        let newContracts = 0;
        let updatedContracts = 0;
        const previewItems = [];
        for (const empData of empMap.values()) {
            const existingEmp = existingByNik.get(empData.nik);
            const existingList = existingEmp?.contracts || [];
            if (existingEmp)
                existingEmployees++;
            else
                newEmployees++;
            // Deduplicate incoming contracts within Excel
            const dedupedMap = new Map();
            for (const c of empData.contracts) {
                const key = `${toUtcDayKey(c.startDate)}|${toUtcDayKey(c.endDate)}`;
                const prev = dedupedMap.get(key);
                if (!prev) {
                    dedupedMap.set(key, c);
                }
                else {
                    dedupedMap.set(key, {
                        ...prev,
                        contractNumber: c.contractNumber || prev.contractNumber,
                        statusStr: c.statusStr || prev.statusStr,
                        contractType: c.contractType === 'PKWTT' ? 'PKWTT' : prev.contractType,
                    });
                }
            }
            const incoming = Array.from(dedupedMap.values()).sort((a, b) => a.startDate.getTime() - b.startDate.getTime());
            const previewContracts = incoming.map((c) => {
                const sKey = toUtcDayKey(c.startDate);
                const eKey = toUtcDayKey(c.endDate);
                if (mode === 'replace') {
                    newContracts++;
                    return {
                        contractNumber: c.contractNumber,
                        startDate: sKey,
                        endDate: eKey,
                        contractType: c.contractType,
                        action: 'REPLACE',
                    };
                }
                const match = existingList.find((ex) => {
                    const samePeriod = toUtcDayKey(ex.startDate) === sKey && toUtcDayKey(ex.endDate) === eKey;
                    const sameNumber = Boolean(c.contractNumber && ex.contractNumber && ex.contractNumber.trim() === c.contractNumber.trim());
                    return samePeriod || sameNumber;
                });
                if (match) {
                    updatedContracts++;
                    return {
                        contractNumber: c.contractNumber || match.contractNumber,
                        startDate: sKey,
                        endDate: eKey,
                        contractType: c.contractType,
                        action: 'UPDATE',
                    };
                }
                // Check partial overlap warning
                const partialOverlap = existingList.find((ex) => sKey <= toUtcDayKey(ex.endDate) && eKey >= toUtcDayKey(ex.startDate));
                const warnMsg = partialOverlap
                    ? `Tumpang tindih dengan Kontrak Ke-${partialOverlap.sequence} (${toUtcDayKey(partialOverlap.startDate)} s/d ${toUtcDayKey(partialOverlap.endDate)})`
                    : undefined;
                if (warnMsg) {
                    warnings.push(`NIK ${empData.nik} (${empData.name}): ${warnMsg}`);
                }
                newContracts++;
                return {
                    contractNumber: c.contractNumber,
                    startDate: sKey,
                    endDate: eKey,
                    contractType: c.contractType,
                    action: 'NEW',
                    warning: warnMsg,
                };
            });
            previewItems.push({
                nik: empData.nik,
                name: empData.name,
                department: empData.department,
                position: empData.position,
                employmentType: empData.employmentType,
                joinDate: toUtcDayKey(empData.joinDate),
                employeeAction: existingEmp ? 'UPDATE' : 'CREATE',
                existingContractsCount: existingList.length,
                contracts: previewContracts,
            });
        }
        // Check duplicate names in batch
        const nameToNiks = new Map();
        for (const [nik, data] of empMap.entries()) {
            const norm = data.name.toLowerCase().replace(/[^\w\s]/gi, '').replace(/\s+/g, ' ').trim();
            if (!nameToNiks.has(norm))
                nameToNiks.set(norm, []);
            nameToNiks.get(norm).push(nik);
        }
        let duplicateNameCount = 0;
        for (const niksForName of nameToNiks.values()) {
            if (niksForName.length > 1)
                duplicateNameCount++;
        }
        if (duplicateNameCount > 0) {
            warnings.push(`Terdeteksi ${duplicateNameCount} nama karyawan dengan NIK berbeda di dalam file.`);
        }
        return res.json({
            mode,
            summary: {
                totalRows: employees.length,
                totalEmployees: empMap.size,
                newEmployees,
                existingEmployees,
                newContracts,
                updatedContracts,
                errorCount: errors.length,
                warningCount: warnings.length,
                duplicateNameCount,
            },
            errors,
            warnings,
            previewItems,
        });
    }
    catch (error) {
        console.error('Error previewing bulk import:', error);
        return res.status(500).json({ error: 'Gagal memvalidasi data pratinjau import.' });
    }
});
// POST /api/employees/bulk-import
router.post('/bulk-import', auth_1.authenticateJWT, (0, auth_1.requireRole)(['ADMIN', 'MANAGEMENT']), async (req, res) => {
    try {
        const { employees, importMode } = req.body;
        const mode = importMode === 'replace' ? 'replace' : 'merge';
        if (!Array.isArray(employees) || employees.length === 0) {
            return res.status(400).json({ error: 'Data karyawan untuk diproses tidak valid.' });
        }
        let successCount = 0;
        const { empMap, failedCount: initialFailedCount, errors } = parseBulkImportRows(employees);
        let failedCount = initialFailedCount;
        // Sync departments in batch
        const uniqueDepts = Array.from(new Set(Array.from(empMap.values()).map((e) => e.department).filter(Boolean)));
        const existingDepts = await prisma_1.default.department.findMany({
            where: { name: { in: uniqueDepts } },
            select: { name: true },
        });
        const existingDeptNames = new Set(existingDepts.map((d) => d.name));
        const missingDepts = uniqueDepts.filter((d) => !existingDeptNames.has(d));
        if (missingDepts.length > 0) {
            await prisma_1.default.department.createMany({
                data: missingDepts.map((name) => ({ name })),
                skipDuplicates: true,
            });
        }
        // Sync positions in batch
        const uniquePositions = Array.from(new Set(Array.from(empMap.values()).map((e) => e.position).filter(Boolean)));
        const existingPositions = await prisma_1.default.position.findMany({
            where: { name: { in: uniquePositions } },
            select: { name: true },
        });
        const existingPosNames = new Set(existingPositions.map((p) => p.name));
        const missingPositions = uniquePositions.filter((p) => !existingPosNames.has(p));
        if (missingPositions.length > 0) {
            await prisma_1.default.position.createMany({
                data: missingPositions.map((name) => ({ name })),
                skipDuplicates: true,
            });
        }
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const empDataList = Array.from(empMap.values());
        const employeeRecords = {}; // nik -> id
        // Upsert employees in parallel chunks of 50 for rapid database execution
        const CHUNK_SIZE = 50;
        for (let i = 0; i < empDataList.length; i += CHUNK_SIZE) {
            const chunk = empDataList.slice(i, i + CHUNK_SIZE);
            await Promise.all(chunk.map(async (empData) => {
                try {
                    const employee = await prisma_1.default.employee.upsert({
                        where: { nik: empData.nik },
                        update: {
                            name: empData.name,
                            ...(empData.email ? { email: empData.email } : {}),
                            phone: empData.phone,
                            department: empData.department,
                            position: empData.position,
                            level: empData.level,
                            employmentType: empData.employmentType,
                            joinDate: empData.joinDate,
                        },
                        create: {
                            nik: empData.nik,
                            name: empData.name,
                            email: empData.email,
                            phone: empData.phone,
                            department: empData.department,
                            position: empData.position,
                            level: empData.level,
                            employmentType: empData.employmentType,
                            joinDate: empData.joinDate,
                        },
                    });
                    employeeRecords[empData.nik] = employee.id;
                    successCount++;
                }
                catch (err) {
                    failedCount++;
                    const errorMessage = err instanceof Error ? err.message : String(err);
                    errors.push(`Error NIK ${empData.nik}: ${errorMessage}`);
                }
            }));
        }
        const buildContractStatusAndNotes = (c, empType, seq, isLatest) => {
            const isPKWTTContract = c.contractType === 'PKWTT' || empType === 'PKWTT';
            const diffDays = Math.ceil((c.endDate.getTime() - today.getTime()) / (1000 * 3600 * 24));
            const isResign = c.statusStr.toLowerCase().includes('resign') ||
                c.statusStr.toLowerCase().includes('exit') ||
                c.statusStr.toLowerCase().includes('keluar');
            let status = 'AKTIF';
            if (isResign) {
                status = 'RESIGN';
            }
            else if (isLatest) {
                if (isPKWTTContract) {
                    status = 'AKTIF';
                }
                else if (diffDays <= 0) {
                    status = 'EXPIRED';
                }
                else if (diffDays <= 30) {
                    status = 'AKAN_BERAKHIR';
                }
                else {
                    status = 'AKTIF';
                }
            }
            const notes = isResign
                ? `Resign${c.statusStr ? ` - ${c.statusStr}` : ''}`
                : isPKWTTContract && isLatest
                    ? (c.statusStr ? c.statusStr : 'Diangkat Tetap (PKWTT)')
                    : (c.statusStr ? c.statusStr : `Kontrak Ke-${seq}`);
            return { status, notes, isResign };
        };
        const validEmpIds = Object.values(employeeRecords);
        if (validEmpIds.length > 0) {
            if (mode === 'replace') {
                // Replace mode: delete existing contracts for imported employees
                await prisma_1.default.contract.deleteMany({
                    where: { employeeId: { in: validEmpIds } },
                });
            }
            const existingContractsByEmp = new Map();
            if (mode === 'merge') {
                const existingAll = await prisma_1.default.contract.findMany({
                    where: { employeeId: { in: validEmpIds } },
                    orderBy: [{ startDate: 'asc' }, { sequence: 'asc' }, { createdAt: 'asc' }],
                    select: {
                        id: true,
                        employeeId: true,
                        contractNumber: true,
                        startDate: true,
                        endDate: true,
                        sequence: true,
                        status: true,
                        notes: true,
                    },
                });
                for (const c of existingAll) {
                    if (!existingContractsByEmp.has(c.employeeId)) {
                        existingContractsByEmp.set(c.employeeId, []);
                    }
                    existingContractsByEmp.get(c.employeeId).push(c);
                }
            }
            const contractsToCreate = [];
            const contractsToUpdate = [];
            const employeesToResequence = new Set();
            for (const empData of empDataList) {
                const empId = employeeRecords[empData.nik];
                if (!empId)
                    continue;
                const existingList = existingContractsByEmp.get(empId) || [];
                // Deduplicate incoming contracts within the same Excel by startDate|endDate
                const dedupedMap = new Map();
                for (const c of empData.contracts) {
                    const key = `${toUtcDayKey(c.startDate)}|${toUtcDayKey(c.endDate)}`;
                    const prev = dedupedMap.get(key);
                    if (!prev) {
                        dedupedMap.set(key, c);
                    }
                    else {
                        dedupedMap.set(key, {
                            ...prev,
                            contractNumber: c.contractNumber || prev.contractNumber,
                            statusStr: c.statusStr || prev.statusStr,
                            contractType: c.contractType === 'PKWTT' ? 'PKWTT' : prev.contractType,
                        });
                    }
                }
                const incomingContracts = Array.from(dedupedMap.values()).sort((a, b) => a.startDate.getTime() - b.startDate.getTime());
                // Auto-create permanent contract if employee is PKWTT and has no contracts at all
                if (incomingContracts.length === 0 && existingList.length === 0 && empData.employmentType === 'PKWTT') {
                    incomingContracts.push({
                        contractNumber: null,
                        startDate: empData.joinDate,
                        endDate: new Date('2099-12-31T00:00:00.000Z'),
                        statusStr: 'Aktif (PKWTT)',
                        contractType: 'PKWTT',
                    });
                }
                if (incomingContracts.length === 0)
                    continue;
                if (mode === 'replace') {
                    const total = incomingContracts.length;
                    for (let i = 0; i < total; i++) {
                        const c = incomingContracts[i];
                        const seq = i + 1;
                        const { status, notes } = buildContractStatusAndNotes(c, empData.employmentType, seq, i === total - 1);
                        contractsToCreate.push({
                            employeeId: empId,
                            contractNumber: c.contractNumber,
                            contractType: c.contractType,
                            sequence: seq,
                            startDate: c.startDate,
                            endDate: c.endDate,
                            status,
                            notes,
                            createdById: req.user?.id || null,
                        });
                    }
                }
                else {
                    // Merge mode: update matching periods/contract numbers, append only new periods
                    let maxSeq = existingList.reduce((m, c) => Math.max(m, c.sequence), 0);
                    let hasNewOrChanged = false;
                    for (const c of incomingContracts) {
                        const cStartKey = toUtcDayKey(c.startDate);
                        const cEndKey = toUtcDayKey(c.endDate);
                        const match = existingList.find((ex) => {
                            const samePeriod = toUtcDayKey(ex.startDate) === cStartKey && toUtcDayKey(ex.endDate) === cEndKey;
                            const sameNumber = Boolean(c.contractNumber && ex.contractNumber && ex.contractNumber.trim() === c.contractNumber.trim());
                            return samePeriod || sameNumber;
                        });
                        if (match) {
                            const { status, notes, isResign } = buildContractStatusAndNotes(c, empData.employmentType, match.sequence, true);
                            contractsToUpdate.push({
                                id: match.id,
                                data: {
                                    ...(c.contractNumber ? { contractNumber: c.contractNumber } : {}),
                                    contractType: c.contractType,
                                    startDate: c.startDate,
                                    endDate: c.endDate,
                                    ...(isResign ? { status: 'RESIGN' } : { status }),
                                    ...(c.statusStr ? { notes } : {}),
                                },
                            });
                            hasNewOrChanged = true;
                        }
                        else {
                            maxSeq += 1;
                            const { status, notes } = buildContractStatusAndNotes(c, empData.employmentType, maxSeq, true);
                            contractsToCreate.push({
                                employeeId: empId,
                                contractNumber: c.contractNumber,
                                contractType: c.contractType,
                                sequence: maxSeq,
                                startDate: c.startDate,
                                endDate: c.endDate,
                                status,
                                notes,
                                createdById: req.user?.id || null,
                            });
                            hasNewOrChanged = true;
                        }
                    }
                    if (hasNewOrChanged) {
                        employeesToResequence.add(empId);
                    }
                }
            }
            // Apply updates in chunks
            if (contractsToUpdate.length > 0) {
                for (let i = 0; i < contractsToUpdate.length; i += 50) {
                    await Promise.all(contractsToUpdate.slice(i, i + 50).map((u) => prisma_1.default.contract.update({ where: { id: u.id }, data: u.data })));
                }
            }
            // Batch insert all new contracts in chunks of 500
            if (contractsToCreate.length > 0) {
                for (let i = 0; i < contractsToCreate.length; i += 500) {
                    await prisma_1.default.contract.createMany({
                        data: contractsToCreate.slice(i, i + 500),
                    });
                }
            }
            // Chronologically resequence 1..N and normalize statuses for merged employees
            if (mode === 'merge' && employeesToResequence.size > 0) {
                const empIdsToFix = Array.from(employeesToResequence);
                for (let i = 0; i < empIdsToFix.length; i += 50) {
                    await Promise.all(empIdsToFix.slice(i, i + 50).map(async (empId) => {
                        const allC = await prisma_1.default.contract.findMany({
                            where: { employeeId: empId },
                            orderBy: [{ startDate: 'asc' }, { createdAt: 'asc' }],
                            select: { id: true, sequence: true },
                        });
                        for (let idx = 0; idx < allC.length; idx++) {
                            if (allC[idx].sequence !== idx + 1) {
                                await prisma_1.default.contract.update({
                                    where: { id: allC[idx].id },
                                    data: { sequence: idx + 1 },
                                });
                            }
                        }
                        await (0, contractNormalizer_1.normalizeEmployeeContractStatuses)(empId);
                    }));
                }
            }
        }
        // Check for potential duplicate names with different NIK in this batch
        const nameToNiks = new Map();
        for (const [nik, data] of empMap.entries()) {
            const norm = data.name.toLowerCase().replace(/[^\w\s]/gi, '').replace(/\s+/g, ' ').trim();
            if (!nameToNiks.has(norm))
                nameToNiks.set(norm, []);
            nameToNiks.get(norm).push(nik);
        }
        let duplicateWarning = '';
        let duplicateCount = 0;
        for (const [_, niks] of nameToNiks.entries()) {
            if (niks.length > 1) {
                duplicateCount++;
            }
        }
        if (duplicateCount > 0) {
            duplicateWarning = ` Terdeteksi ${duplicateCount} nama dengan NIK berbeda (kemungkinan typo NIK). Buka menu "Rekonsiliasi Data" untuk menggabungkannya.`;
        }
        await (0, auditLogger_1.logAudit)(req.user?.id, 'BULK_IMPORT', 'EMPLOYEE', `Imported ${successCount} employees (${failedCount} failed)`, req.ip || '');
        return res.json({
            message: `Proses import selesai. Berhasil: ${successCount} karyawan, Gagal: ${failedCount}.${duplicateWarning}`,
            successCount,
            failedCount,
            duplicateCount,
            errors,
        });
    }
    catch (error) {
        return res.status(500).json({ error: 'Gagal memproses bulk import karyawan.' });
    }
});
exports.default = router;

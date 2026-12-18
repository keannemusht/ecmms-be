"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const prisma_1 = __importDefault(require("../prisma"));
const auth_1 = require("../middleware/auth");
const contractNormalizer_1 = require("../services/contractNormalizer");
const router = (0, express_1.Router)();
// GET /api/dashboard/summary
router.get('/summary', auth_1.authenticateJWT, (0, auth_1.requireRole)(['ADMIN', 'MANAGEMENT']), async (req, res) => {
    try {
        // Ensure contracts are normalized before summarizing
        await (0, contractNormalizer_1.normalizeEmployeeContractStatuses)();
        const employeesWithContracts = await prisma_1.default.employee.findMany({
            include: {
                contracts: {
                    orderBy: [{ sequence: 'asc' }, { startDate: 'asc' }, { createdAt: 'asc' }],
                },
            },
        });
        // Counts by Employment Type
        const totalEmployees = employeesWithContracts.length;
        const pkwtCount = employeesWithContracts.filter((e) => e.employmentType === 'PKWT').length;
        const pkwttCount = employeesWithContracts.filter((e) => e.employmentType === 'PKWTT').length;
        const magangCount = employeesWithContracts.filter((e) => e.employmentType === 'MAGANG').length;
        // Evaluate counts and action lists strictly from each employee's latest contract
        let activeContracts = 0;
        let expiringContracts = 0;
        let expiredContracts = 0;
        let extendedContracts = 0;
        let resignContracts = 0;
        const overdueContractsList = [];
        const expiring30DaysList = [];
        for (const emp of employeesWithContracts) {
            if (emp.contracts.length === 0)
                continue;
            // Historical contracts (all except the latest) count as extended/historical
            extendedContracts += emp.contracts.length - 1;
            const latest = emp.contracts[emp.contracts.length - 1];
            const isPKWTT = emp.employmentType === 'PKWTT' || latest.contractType === 'PKWTT';
            if (latest.status === 'AKTIF')
                activeContracts++;
            else if (latest.status === 'AKAN_BERAKHIR')
                expiringContracts++;
            else if (latest.status === 'EXPIRED')
                expiredContracts++;
            else if (latest.status === 'DIPERPANJANG')
                extendedContracts++;
            else if (latest.status === 'RESIGN')
                resignContracts++;
            const { contracts: _contracts, ...employeeData } = emp;
            if (!isPKWTT && latest.status === 'EXPIRED') {
                overdueContractsList.push({ ...latest, employee: employeeData });
            }
            else if (!isPKWTT && latest.status === 'AKAN_BERAKHIR') {
                expiring30DaysList.push({ ...latest, employee: employeeData });
            }
        }
        overdueContractsList.sort((a, b) => new Date(a.endDate).getTime() - new Date(b.endDate).getTime());
        expiring30DaysList.sort((a, b) => new Date(a.endDate).getTime() - new Date(b.endDate).getTime());
        return res.json({
            employees: {
                total: totalEmployees,
                pkwt: pkwtCount,
                pkwtt: pkwttCount,
                magang: magangCount,
            },
            contracts: {
                aktif: activeContracts,
                akanBerakhir: expiringContracts,
                expired: expiredContracts,
                diperpanjang: extendedContracts,
                resign: resignContracts,
            },
            overdueCount: overdueContractsList.length,
            overdueList: overdueContractsList,
            expiring30DaysCount: expiring30DaysList.length,
            expiring30DaysList: expiring30DaysList,
        });
    }
    catch (error) {
        console.error('Error fetching dashboard summary:', error);
        return res.status(500).json({ error: 'Gagal mengambil data ringkasan dashboard.' });
    }
});
// GET /api/dashboard/expiring-contracts?days=7|30|60|90
router.get('/expiring-contracts', auth_1.authenticateJWT, (0, auth_1.requireRole)(['ADMIN', 'MANAGEMENT']), async (req, res) => {
    try {
        const days = parseInt(req.query.days) || 30;
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const futureDate = new Date(today);
        futureDate.setDate(today.getDate() + days);
        futureDate.setHours(23, 59, 59, 999);
        const employeesWithContracts = await prisma_1.default.employee.findMany({
            where: {
                employmentType: { not: 'PKWTT' },
            },
            include: {
                contracts: {
                    orderBy: [{ sequence: 'asc' }, { startDate: 'asc' }, { createdAt: 'asc' }],
                },
            },
        });
        const contracts = [];
        for (const emp of employeesWithContracts) {
            if (emp.contracts.length === 0)
                continue;
            const latest = emp.contracts[emp.contracts.length - 1];
            if (latest.contractType !== 'PKWTT' &&
                (latest.status === 'AKTIF' || latest.status === 'AKAN_BERAKHIR') &&
                latest.endDate >= today &&
                latest.endDate <= futureDate) {
                const { contracts: _contracts, ...employeeData } = emp;
                contracts.push({ ...latest, employee: employeeData });
            }
        }
        contracts.sort((a, b) => new Date(a.endDate).getTime() - new Date(b.endDate).getTime());
        return res.json({
            days,
            count: contracts.length,
            contracts,
        });
    }
    catch (error) {
        return res.status(500).json({ error: 'Gagal mengambil daftar kontrak yang akan berakhir.' });
    }
});
// GET /api/dashboard/charts
router.get('/charts', auth_1.authenticateJWT, (0, auth_1.requireRole)(['ADMIN', 'MANAGEMENT']), async (req, res) => {
    try {
        // Department Distribution
        const employees = await prisma_1.default.employee.findMany({
            select: { department: true, employmentType: true },
        });
        const deptMap = {};
        const typeMap = {};
        employees.forEach((emp) => {
            deptMap[emp.department] = (deptMap[emp.department] || 0) + 1;
            typeMap[emp.employmentType] = (typeMap[emp.employmentType] || 0) + 1;
        });
        const departmentData = Object.keys(deptMap).map((dept) => ({
            name: dept,
            value: deptMap[dept],
        }));
        const contractTypeData = Object.keys(typeMap).map((type) => ({
            name: type,
            value: typeMap[type],
        }));
        return res.json({
            departmentData,
            contractTypeData,
        });
    }
    catch (error) {
        return res.status(500).json({ error: 'Gagal mengambil data grafik dashboard.' });
    }
});
exports.default = router;

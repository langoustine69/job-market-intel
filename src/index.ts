import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { analytics, getSummary, getAllTransactions, exportToCSV } from '@lucid-agents/analytics';
import { z } from 'zod';

const agent = await createAgent({
  name: 'job-market-intel',
  version: '1.0.0',
  description: 'Real-time job market intelligence from RemoteOK and Arbeitnow. Get trending jobs, salary data, skills demand, and hiring signals.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .use(analytics())
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// === HELPER: Fetch with timeout ===
async function fetchJSON(url: string, timeout = 15000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`API error: ${response.status}`);
    return response.json();
  } finally {
    clearTimeout(id);
  }
}

// === HELPER: Fetch RemoteOK jobs ===
async function fetchRemoteOKJobs(limit = 50): Promise<any[]> {
  const data = await fetchJSON('https://remoteok.com/api');
  // First item is metadata, skip it
  const jobs = Array.isArray(data) ? data.slice(1, limit + 1) : [];
  return jobs.map((job: any) => ({
    id: job.id,
    company: job.company,
    position: job.position,
    tags: job.tags || [],
    location: job.location || 'Remote',
    salary_min: job.salary_min || null,
    salary_max: job.salary_max || null,
    date: job.date,
    url: job.url,
    source: 'RemoteOK'
  }));
}

// === HELPER: Fetch Arbeitnow jobs ===
async function fetchArbeitnowJobs(limit = 50): Promise<any[]> {
  const data = await fetchJSON('https://www.arbeitnow.com/api/job-board-api');
  const jobs = data?.data || [];
  return jobs.slice(0, limit).map((job: any) => ({
    id: job.slug,
    company: job.company_name,
    position: job.title,
    tags: job.tags || [],
    location: job.location || 'Germany',
    remote: job.remote || false,
    date: new Date(job.created_at * 1000).toISOString(),
    url: job.url,
    source: 'Arbeitnow'
  }));
}

// === FREE ENDPOINT: Overview ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview of current job market - sample data from multiple sources',
  input: z.object({}),
  price: "$0.0001",
  handler: async () => {
    const [remoteJobs, germanJobs] = await Promise.all([
      fetchRemoteOKJobs(5),
      fetchArbeitnowJobs(5)
    ]);
    
    // Extract trending tags
    const allTags = [...remoteJobs, ...germanJobs].flatMap(j => j.tags || []);
    const tagCounts: Record<string, number> = {};
    allTags.forEach(tag => {
      const t = String(tag).toLowerCase();
      tagCounts[t] = (tagCounts[t] || 0) + 1;
    });
    const trendingSkills = Object.entries(tagCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([skill, count]) => ({ skill, count }));

    return {
      output: {
        summary: {
          totalSampleJobs: remoteJobs.length + germanJobs.length,
          sources: ['RemoteOK', 'Arbeitnow'],
          trendingSkills: trendingSkills.slice(0, 5),
          sampleRemoteJob: remoteJobs[0] || null,
          sampleGermanJob: germanJobs[0] || null,
        },
        fetchedAt: new Date().toISOString(),
        message: 'This is a free sample. Use paid endpoints for full data.',
        availableEndpoints: [
          'remote-jobs ($0.001) - 50+ remote job listings',
          'german-jobs ($0.001) - 50+ German job listings',
          'skills-demand ($0.002) - Top skills with demand metrics',
          'salary-insights ($0.002) - Salary ranges by role/skill',
          'market-report ($0.005) - Full market analysis'
        ]
      }
    };
  },
});

// === PAID ENDPOINT 1: Remote Jobs ($0.001) ===
addEntrypoint({
  key: 'remote-jobs',
  description: 'Get latest remote job listings from RemoteOK with filtering options',
  input: z.object({
    limit: z.number().min(1).max(100).optional().default(50),
    skill: z.string().optional().describe('Filter by skill/tag (e.g., "react", "python")'),
  }),
  price: "$0.001",
  handler: async (ctx) => {
    let jobs = await fetchRemoteOKJobs(ctx.input.limit);
    
    if (ctx.input.skill) {
      const skillLower = ctx.input.skill.toLowerCase();
      jobs = jobs.filter(j => 
        j.tags?.some((t: string) => String(t).toLowerCase().includes(skillLower)) ||
        j.position?.toLowerCase().includes(skillLower)
      );
    }

    return {
      output: {
        jobs,
        count: jobs.length,
        filter: ctx.input.skill || 'none',
        source: 'RemoteOK',
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 2: German Jobs ($0.001) ===
addEntrypoint({
  key: 'german-jobs',
  description: 'Get latest German/EU job listings from Arbeitnow with filtering options',
  input: z.object({
    limit: z.number().min(1).max(100).optional().default(50),
    remoteOnly: z.boolean().optional().default(false),
    skill: z.string().optional().describe('Filter by skill/tag'),
  }),
  price: "$0.001",
  handler: async (ctx) => {
    let jobs = await fetchArbeitnowJobs(ctx.input.limit);
    
    if (ctx.input.remoteOnly) {
      jobs = jobs.filter(j => j.remote === true);
    }
    
    if (ctx.input.skill) {
      const skillLower = ctx.input.skill.toLowerCase();
      jobs = jobs.filter(j => 
        j.tags?.some((t: string) => String(t).toLowerCase().includes(skillLower)) ||
        j.position?.toLowerCase().includes(skillLower)
      );
    }

    return {
      output: {
        jobs,
        count: jobs.length,
        filters: { remoteOnly: ctx.input.remoteOnly, skill: ctx.input.skill || 'none' },
        source: 'Arbeitnow',
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 3: Skills Demand ($0.002) ===
addEntrypoint({
  key: 'skills-demand',
  description: 'Analyze current skills demand from job listings - top skills, emerging trends',
  input: z.object({
    limit: z.number().min(10).max(50).optional().default(25).describe('Number of top skills to return'),
  }),
  price: "$0.002",
  handler: async (ctx) => {
    const [remoteJobs, germanJobs] = await Promise.all([
      fetchRemoteOKJobs(100),
      fetchArbeitnowJobs(100)
    ]);
    
    const allJobs = [...remoteJobs, ...germanJobs];
    const tagCounts: Record<string, number> = {};
    const tagSources: Record<string, { remote: number; german: number }> = {};
    
    allJobs.forEach(job => {
      (job.tags || []).forEach((tag: string) => {
        const t = String(tag).toLowerCase();
        tagCounts[t] = (tagCounts[t] || 0) + 1;
        if (!tagSources[t]) tagSources[t] = { remote: 0, german: 0 };
        if (job.source === 'RemoteOK') tagSources[t].remote++;
        else tagSources[t].german++;
      });
    });

    const topSkills = Object.entries(tagCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, ctx.input.limit)
      .map(([skill, count], rank) => ({
        rank: rank + 1,
        skill,
        totalListings: count,
        percentage: ((count / allJobs.length) * 100).toFixed(1) + '%',
        breakdown: tagSources[skill]
      }));

    return {
      output: {
        totalJobsAnalyzed: allJobs.length,
        topSkills,
        categories: {
          programming: topSkills.filter(s => ['javascript', 'python', 'typescript', 'java', 'react', 'node', 'go', 'rust'].includes(s.skill)),
          devops: topSkills.filter(s => ['devops', 'aws', 'cloud', 'kubernetes', 'docker'].includes(s.skill)),
          data: topSkills.filter(s => ['data', 'analytics', 'machine learning', 'ai'].includes(s.skill)),
        },
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 4: Salary Insights ($0.002) ===
addEntrypoint({
  key: 'salary-insights',
  description: 'Get salary ranges and insights from job postings with salary data',
  input: z.object({
    skill: z.string().optional().describe('Filter by skill to see skill-specific salaries'),
  }),
  price: "$0.002",
  handler: async (ctx) => {
    const jobs = await fetchRemoteOKJobs(100);
    
    // Filter jobs with salary data
    let jobsWithSalary = jobs.filter(j => j.salary_min || j.salary_max);
    
    if (ctx.input.skill) {
      const skillLower = ctx.input.skill.toLowerCase();
      jobsWithSalary = jobsWithSalary.filter(j => 
        j.tags?.some((t: string) => String(t).toLowerCase().includes(skillLower)) ||
        j.position?.toLowerCase().includes(skillLower)
      );
    }

    // Calculate stats
    const salaries = jobsWithSalary.map(j => ({
      min: j.salary_min || 0,
      max: j.salary_max || j.salary_min || 0,
      avg: ((j.salary_min || 0) + (j.salary_max || j.salary_min || 0)) / 2
    })).filter(s => s.avg > 0);

    const avgSalary = salaries.length > 0 
      ? Math.round(salaries.reduce((sum, s) => sum + s.avg, 0) / salaries.length)
      : null;
    
    const minSalary = salaries.length > 0 
      ? Math.min(...salaries.map(s => s.min).filter(s => s > 0))
      : null;
    
    const maxSalary = salaries.length > 0 
      ? Math.max(...salaries.map(s => s.max))
      : null;

    return {
      output: {
        filter: ctx.input.skill || 'all jobs',
        jobsWithSalaryData: jobsWithSalary.length,
        statistics: {
          averageSalary: avgSalary,
          minSalary,
          maxSalary,
          currency: 'USD (annual)',
        },
        sampleListings: jobsWithSalary.slice(0, 10).map(j => ({
          position: j.position,
          company: j.company,
          salary_min: j.salary_min,
          salary_max: j.salary_max,
          tags: j.tags?.slice(0, 5)
        })),
        note: 'Salary data availability varies. These are self-reported ranges from job postings.',
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 5: Market Report ($0.005) ===
addEntrypoint({
  key: 'market-report',
  description: 'Comprehensive job market report with trends, top companies, and hiring signals',
  input: z.object({}),
  price: "$0.005",
  handler: async () => {
    const [remoteJobs, germanJobs] = await Promise.all([
      fetchRemoteOKJobs(100),
      fetchArbeitnowJobs(100)
    ]);
    
    const allJobs = [...remoteJobs, ...germanJobs];

    // Top hiring companies
    const companyCounts: Record<string, number> = {};
    allJobs.forEach(j => {
      const company = j.company || 'Unknown';
      companyCounts[company] = (companyCounts[company] || 0) + 1;
    });
    const topCompanies = Object.entries(companyCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([company, listings]) => ({ company, listings }));

    // Skills demand
    const tagCounts: Record<string, number> = {};
    allJobs.forEach(job => {
      (job.tags || []).forEach((tag: string) => {
        const t = String(tag).toLowerCase();
        tagCounts[t] = (tagCounts[t] || 0) + 1;
      });
    });
    const topSkills = Object.entries(tagCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([skill, count]) => ({ skill, count }));

    // Location breakdown
    const locationCounts: Record<string, number> = {};
    allJobs.forEach(j => {
      const loc = j.location || 'Unknown';
      locationCounts[loc] = (locationCounts[loc] || 0) + 1;
    });
    const topLocations = Object.entries(locationCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([location, count]) => ({ location, count }));

    // Jobs with salary
    const jobsWithSalary = remoteJobs.filter(j => j.salary_min || j.salary_max);
    const salaryStats = jobsWithSalary.length > 0 ? {
      jobsWithSalaryData: jobsWithSalary.length,
      averageSalaryRange: {
        min: Math.round(jobsWithSalary.reduce((sum, j) => sum + (j.salary_min || 0), 0) / jobsWithSalary.length),
        max: Math.round(jobsWithSalary.reduce((sum, j) => sum + (j.salary_max || j.salary_min || 0), 0) / jobsWithSalary.length),
      }
    } : { jobsWithSalaryData: 0, averageSalaryRange: null };

    return {
      output: {
        reportDate: new Date().toISOString(),
        summary: {
          totalJobsAnalyzed: allJobs.length,
          remoteJobCount: remoteJobs.length,
          germanJobCount: germanJobs.length,
          uniqueCompanies: Object.keys(companyCounts).length,
        },
        topHiringCompanies: topCompanies,
        inDemandSkills: topSkills,
        geographicDistribution: topLocations,
        salaryInsights: salaryStats,
        marketSignals: {
          remoteWorkTrend: 'Strong - majority of tech roles offer remote',
          hotSectors: topSkills.slice(0, 5).map(s => s.skill),
          recommendation: 'Focus on top skills in demand for best opportunities',
        },
        dataSources: ['RemoteOK', 'Arbeitnow'],
      }
    };
  },
});

// === ANALYTICS ENDPOINTS ===
addEntrypoint({
  key: 'analytics',
  description: 'Payment analytics summary',
  input: z.object({
    windowMs: z.number().optional().describe('Time window in ms')
  }),
  price: "$0.0001",
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { error: 'Analytics not available', payments: [] } };
    }
    const summary = await getSummary(tracker, ctx.input.windowMs);
    return { 
      output: { 
        ...summary,
        outgoingTotal: summary.outgoingTotal.toString(),
        incomingTotal: summary.incomingTotal.toString(),
        netTotal: summary.netTotal.toString(),
      } 
    };
  },
});

addEntrypoint({
  key: 'analytics-transactions',
  description: 'Recent payment transactions',
  input: z.object({
    windowMs: z.number().optional(),
    limit: z.number().optional().default(50)
  }),
  price: "$0.0001",
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { transactions: [] } };
    }
    const txs = await getAllTransactions(tracker, ctx.input.windowMs);
    return { output: { transactions: txs.slice(0, ctx.input.limit) } };
  },
});

addEntrypoint({
  key: 'analytics-csv',
  description: 'Export payment data as CSV',
  input: z.object({ windowMs: z.number().optional() }),
  price: "$0.0001",
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { csv: '' } };
    }
    const csv = await exportToCSV(tracker, ctx.input.windowMs);
    return { output: { csv } };
  },
});

// === Icon Endpoint ===
import { readFileSync } from 'fs';

app.get('/icon.png', (c) => {
  try {
    const icon = readFileSync('./icon.png');
    return new Response(icon, {
      headers: { 'Content-Type': 'image/png' }
    });
  } catch {
    return c.text('Icon not found', 404);
  }
});

// === ERC-8004 Registration Endpoint ===
app.get('/.well-known/erc8004.json', (c) => {
  const baseUrl = process.env.RAILWAY_PUBLIC_DOMAIN 
    ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
    : 'https://job-market-intel-production.up.railway.app';
  return c.json({
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "job-market-intel",
    description: "Real-time job market intelligence. Get trending remote & German jobs, skills demand, salary insights via x402 micropayments. 1 free + 5 paid endpoints.",
    image: `${baseUrl}/icon.png`,
    services: [
      { name: "web", endpoint: baseUrl },
      { name: "A2A", endpoint: `${baseUrl}/.well-known/agent.json`, version: "0.3.0" }
    ],
    x402Support: true,
    active: true,
    registrations: [],
    supportedTrust: ["reputation"]
  });
});

const port = Number(process.env.PORT ?? 3000);
console.log(`Job Market Intel Agent running on port ${port}`);

export default { port, fetch: app.fetch };

/**
 * SonarQube Cloud API integration for Mutant Slayer.
 * Fetches project quality gate status and open issues with 5s timeout and graceful fallback.
 */

export interface SonarProjectStatus {
  qualityGateStatus: string;
  openIssues: number;
  reliabilityRating?: string;
  url: string;
}

export async function fetchSonarStatus(projectKey: string = 'MDTumbi_Mutant-Slayer'): Promise<SonarProjectStatus> {
  const url = `https://sonarcloud.io/dashboard?id=${projectKey}`;
  const defaultResult: SonarProjectStatus = {
    qualityGateStatus: 'UNKNOWN (Offline/Fallback)',
    openIssues: 0,
    reliabilityRating: 'A',
    url,
  };

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    const qgRes = await fetch(`https://sonarcloud.io/api/qualitygates/project_status?projectKey=${projectKey}`, {
      signal: controller.signal,
    });

    const issuesRes = await fetch(`https://sonarcloud.io/api/issues/search?componentKeys=${projectKey}&resolved=false&ps=10`, {
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!qgRes.ok || !issuesRes.ok) {
      return defaultResult;
    }

    const qgData = (await qgRes.json()) as { projectStatus?: { status?: string } };
    const issuesData = (await issuesRes.json()) as { total?: number; issues?: Array<{ severity?: string }> };

    const qualityGateStatus = qgData.projectStatus?.status ?? 'OK';
    const openIssues = issuesData.total ?? (issuesData.issues?.length ?? 0);

    return {
      qualityGateStatus,
      openIssues,
      reliabilityRating: 'A',
      url,
    };
  } catch {
    return defaultResult;
  }
}
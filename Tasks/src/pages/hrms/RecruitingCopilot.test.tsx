import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CandidateCopilot } from './RecruitingCopilot';
import { recruitingCopilotApi } from '../../lib/api';

jest.mock('../../contexts/useAuth', () => ({ useAuth: () => ({ token: 't', user: { id: 'me' } }) }));
jest.mock('../../components/ai/aiStatus', () => ({ useAiFeature: () => true }));
jest.mock('../../components/ai/AiSuggestion', () => ({ AiWhy: () => null }));
jest.mock('../../lib/api', () => ({
  aiApi: {},
  recruitingCopilotApi: { cv: jest.fn(), aiUse: jest.fn(), attachCv: jest.fn(), openCv: jest.fn(), match: jest.fn() },
}));

const api = recruitingCopilotApi as unknown as Record<string, jest.Mock>;

beforeEach(() => {
  jest.clearAllMocks();
  api.cv.mockResolvedValue({ success: true, data: { cvText: '' } });
  api.aiUse.mockResolvedValue({ success: true, data: [] });
  api.openCv.mockResolvedValue({ success: true });
});

describe('CandidateCopilot CV file (AUT-287)', () => {
  it('attaches a CV file and shows the text read from it, so nobody has to paste it', async () => {
    api.attachCv.mockResolvedValue({ success: true, data: { cvFileName: 'Anna CV.pdf', cvText: 'React and TypeScript', textRead: true } });
    const onCvText = jest.fn();
    render(<CandidateCopilot candidate={{ _id: 'c1', name: 'Anna' }} manage onCvText={onCvText} />);
    expect(await screen.findByText('No CV file yet.')).toBeTruthy();

    const file = new File(['%PDF-1.7'], 'Anna CV.pdf', { type: 'application/pdf' });
    fireEvent.change(screen.getByLabelText('CV file (PDF or Word)'), { target: { files: [file] } });
    await waitFor(() => expect(api.attachCv).toHaveBeenCalledWith('c1', file, 't'));
    expect(await screen.findByText('CV file: Anna CV.pdf')).toBeTruthy();
    expect((screen.getByPlaceholderText(/Attach the CV file above/) as HTMLTextAreaElement).value).toBe('React and TypeScript');
    expect(onCvText).toHaveBeenLastCalledWith('React and TypeScript');

    fireEvent.click(screen.getByText('CV file: Anna CV.pdf'));
    await waitFor(() => expect(api.openCv).toHaveBeenCalledWith('c1', 't'));
  });

  it('says so when no text could be read, and keeps the text already there', async () => {
    api.cv.mockResolvedValue({ success: true, data: { cvText: 'Pasted earlier' } });
    api.attachCv.mockResolvedValue({ success: true, data: { cvFileName: 'scan.pdf', cvText: 'Pasted earlier', textRead: false } });
    render(<CandidateCopilot candidate={{ _id: 'c1', cvFileName: 'old.pdf' }} manage onCvText={jest.fn()} />);
    expect(await screen.findByText('CV file: old.pdf')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('CV file (PDF or Word)'), { target: { files: [new File(['x'], 'scan.pdf', { type: 'application/pdf' })] } });
    expect(await screen.findByText(/no text could be read/)).toBeTruthy();
    expect((screen.getByPlaceholderText(/Attach the CV file above/) as HTMLTextAreaElement).value).toBe('Pasted earlier');
  });

  it('shows the reason when the file is refused', async () => {
    api.attachCv.mockResolvedValue({ success: false, message: 'Old Word (.doc) files can’t be read.' });
    render(<CandidateCopilot candidate={{ _id: 'c1' }} manage onCvText={jest.fn()} />);
    fireEvent.change(await screen.findByLabelText('CV file (PDF or Word)'), { target: { files: [new File(['x'], 'cv.doc')] } });
    expect(await screen.findByText(/\.doc\) files can’t be read/)).toBeTruthy();
    expect(screen.getByText('No CV file yet.')).toBeTruthy();
  });
});
